import { api } from '../api.js';
import { $ } from '../utils/dom.js';
import { getSecretChatKey, forgetChatKey, configurePeerTrust } from '../crypto/chatKeys.js';
import { encryptText, decryptText, encryptBytes, decryptBytes, b64ToBuf } from '../crypto/webcrypto.js';
import { getOrCreateIdentity } from '../crypto/identity.js';
import { formatFileSize, nameFor } from '../utils/format.js';
import { loadNotifySettings, notificationFor } from '../utils/notify.js';
import { createPeerTrust } from '../crypto/pinning.js';
import { loadPeerRecord, savePeerRecord } from '../crypto/keyStore.js';

// The "Controller" in this client-side MVC split: the only layer that
// talks to AppState (the Model), the Views, the Socket.IO connection, the
// REST API, and the crypto module all at once. Views never call the API or
// touch crypto directly; AppState never renders anything.
//
// Every chat is one of two kinds (see chat.isSecret):
//   Cloud Chat (default)  — plain text/files, stored server-side, synced
//                            everywhere on login. No crypto touches these.
//   Secret Chat           — genuinely end-to-end encrypted, device-bound,
//                            opt-in. Only these ever call into crypto/*.
export class ChatController {
  constructor({ state, sidebarView, chatView, modalView, socket }) {
    this.state = state;
    this.sidebar = sidebarView;
    this.chat = chatView;
    this.modal = modalView;
    this.socket = socket;

    // Secret Chat identity, created lazily on first use — see ensureIdentity().
    this.myIdentity = null;
    this.identityPromise = null;

    // Pinned contact keys for Secret Chats (see crypto/pinning.js), and what each
    // open Secret Chat's key currently looks like: 'trusted' or 'changed'.
    this.trust = createPeerTrust({ load: loadPeerRecord, save: savePeerRecord });
    configurePeerTrust(this.trust);
    this.trustStates = new Map();

    this.oldestLoaded = new Map(); // chatId -> createdAt cursor of oldest message we have
    this.reachedStart = new Set();
    this.pendingFile = null;
    this.typingTimeout = null;
    this.typingHideTimers = new Map();

    this.previewCache = new Map(); // messageId -> preview string | null
    this.previewInFlight = new Set();

    // messageId -> attachment display info (see buildCloudAttachmentInfo /
    // prepareSecretAttachmentInfo). Populated eagerly whenever a bubble
    // with an attachment is built, so filename/size/preview show up
    // immediately instead of behind a click.
    this.attachmentCache = new Map();

    this.groupSelected = new Map(); // username -> user (for the "new group" modal)
    this.chatModalMode = 'cloud'; // which kind the open "new chat" modal will create

    this.state.addEventListener('chats:changed', () => this.renderSidebar());

    this.wireComposer();
    this.wireSockets();
    this.wireModals();
    this.wireSidebarFilter();
  }

  // -------------------------------------------------------------------
  // Secret Chat identity (lazy — Cloud Chats never touch this)
  // -------------------------------------------------------------------

  // Per-account setting (Settings -> Media): images/files above this size
  // don't auto-preview, they wait for an explicit click. 0 turns auto-
  // preview off entirely.
  autoDownloadLimitBytes() {
    return (this.state.currentUser.autoDownloadLimitMb ?? 5) * 1024 * 1024;
  }

  async ensureIdentity() {
    if (this.myIdentity) return this.myIdentity;
    if (this.identityPromise) return this.identityPromise;

    this.identityPromise = (async () => {
      const { keyPair, publicKeyB64, isNewDevice, mismatched } = await getOrCreateIdentity(
        this.state.currentUser.id,
        this.state.currentUser.publicKey
      );

      if (isNewDevice) {
        alert(
          "This browser doesn't have your Secret Chat key from another device.\n\n" +
            "A fresh key was just created here. Secret Chats from before this point won't be " +
            "readable on this device — that mirrors how Telegram's own Secret Chats work. " +
            "Your Cloud Chats aren't affected at all."
        );
      } else if (mismatched) {
        alert(
          "Your Secret Chat key didn't match what's on file for your account, so it's been " +
            "re-synced automatically.\n\n" +
            'If any Secret Chat messages now show "Unable to decrypt this message," that\'s ' +
            "why — they were encrypted under the previous key pairing and can't be recovered. " +
            "New messages from now on will work normally. Your Cloud Chats aren't affected."
        );
      }

      if (publicKeyB64 !== this.state.currentUser.publicKey) {
        await api.post('/api/auth/keys', { publicKey: publicKeyB64 });
        this.state.currentUser.publicKey = publicKeyB64;
      }

      const identity = { keyPair, publicKeyB64 };
      this.myIdentity = identity;
      return identity;
    })();

    try {
      return await this.identityPromise;
    } finally {
      this.identityPromise = null;
    }
  }

  // -------------------------------------------------------------------
  // Sidebar
  // -------------------------------------------------------------------

  renderSidebar() {
    const chats = this.state.getSortedChats();
    this.sidebar.render(chats, this.state.activeChatId, this.state.currentUser.id, this.previewCache);
    this.kickOffPreviewDecryption(chats);
  }

  kickOffPreviewDecryption(chats) {
    chats.forEach((chat) => {
      const msg = chat.lastMessage;
      if (!msg || msg.attachment) return;

      if (!chat.isSecret) {
        // Cloud chats: content is already plain — nothing to decrypt.
        if (msg.content) this.previewCache.set(msg.id, msg.content);
        return;
      }

      if (!msg.ciphertext) return;
      if (this.previewCache.has(msg.id) || this.previewInFlight.has(msg.id)) return;

      this.previewInFlight.add(msg.id);
      this.decryptSecretMessage(chat, msg)
        .then((text) => this.previewCache.set(msg.id, text))
        .catch(() => this.previewCache.set(msg.id, null))
        .finally(() => {
          this.previewInFlight.delete(msg.id);
          this.renderSidebar();
        });
    });
  }

  async decryptSecretMessage(chat, msg) {
    if (!msg.ciphertext) return null;
    await this.ensureIdentity();
    const key = await getSecretChatKey(chat, this.myIdentity.keyPair, this.state.currentUser.id);
    return decryptText(key, msg.ciphertext, msg.iv);
  }

  // -------------------------------------------------------------------
  // Opening a chat + message history
  // -------------------------------------------------------------------

  // ------------------------------------------------------------------
  // Unread counts & read receipts
  // ------------------------------------------------------------------

  markRead(chatId) {
    this.state.setUnread(chatId, 0);
    this.socket.emit('mark-read', { chatId });
    this.updateTitleBadge();
  }

  updateTitleBadge() {
    const total = this.state.totalUnread();
    document.title = total > 0 ? `(${total > 99 ? '99+' : total}) ${this.baseTitle}` : this.baseTitle;
  }

  // ------------------------------------------------------------------
  // Message actions: reply / edit / delete
  // ------------------------------------------------------------------

  wireMessageMenu() {
    this.messageTexts ??= new Map();
    this.menuMessage = null;
    this.replyTarget = null;
    this.editTarget = null;
    this.baseTitle = document.title;
    this.state.addEventListener?.('chats:changed', () => this.updateTitleBadge());

    const menu = $('#msg-menu');
    const choose = (action) => () => {
      menu.classList.add('hidden');
      if (this.menuMessage) action(this.menuMessage);
    };
    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target)) menu.classList.add('hidden');
    });
    $('#msg-menu-reply').addEventListener('click', choose((m) => this.startReply(m)));
    $('#msg-menu-edit').addEventListener('click', choose((m) => this.startEdit(m)));
    $('#msg-menu-delete').addEventListener('click', choose((m) => this.deleteMessage(m)));
    $('#compose-context-cancel').addEventListener('click', () => this.cancelComposerContext());
    $('#message-input').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.cancelComposerContext();
    });

    // Back in the tab with a chat open: whatever arrived meanwhile is now read.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.state.activeChatId) this.markRead(this.state.activeChatId);
    });
  }

  openMessageMenu(event, msg) {
    event.stopPropagation();
    const chat = this.state.chats.get(msg.chatId);
    if (!chat) return;

    const me = this.state.currentUser.id;
    const mine = msg.sender.id === me;
    const isGroupAdmin = chat.isGroup && chat.admin === me;
    const withinEditWindow = Date.now() - new Date(msg.createdAt).getTime() < 48 * 60 * 60 * 1000;

    this.menuMessage = msg;
    // Editing needs text to edit (attachment-only messages have none) and the 48h window.
    $('#msg-menu-edit').classList.toggle('hidden', !(mine && withinEditWindow && this.messageTexts.has(msg.id)));
    $('#msg-menu-delete').classList.toggle('hidden', !(mine || isGroupAdmin));

    const menu = $('#msg-menu');
    const rect = event.currentTarget.getBoundingClientRect();
    menu.classList.remove('hidden');
    menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8))}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
  }

  startReply(msg) {
    this.cancelComposerContext();
    this.replyTarget = msg;
    const text = this.messageTexts.get(msg.id) || (msg.attachment ? '📎 Attachment' : '');
    this.chat.showComposerContext(`Replying to ${nameFor(msg.sender)}`, text);
    $('#message-input').focus();
  }

  startEdit(msg) {
    this.cancelComposerContext();
    this.editTarget = msg;
    const input = $('#message-input');
    input.value = this.messageTexts.get(msg.id) || '';
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    this.chat.showComposerContext('Editing message', input.value);
    input.focus();
  }

  clearReply() {
    this.replyTarget = null;
    this.chat.hideComposerContext();
  }

  // Leaves reply/edit mode; abandoning an edit also clears the half-edited text.
  cancelComposerContext() {
    const wasEditing = Boolean(this.editTarget);
    this.replyTarget = null;
    this.editTarget = null;
    this.chat.hideComposerContext();
    if (wasEditing) {
      const input = $('#message-input');
      input.value = '';
      input.style.height = 'auto';
    }
  }

  async keyFor(chat) {
    if (!chat.isSecret) return null;
    await this.ensureIdentity();
    return getSecretChatKey(chat, this.myIdentity.keyPair, this.state.currentUser.id);
  }

  async submitEdit(chat, content) {
    const target = this.editTarget;
    const body = {};
    if (chat.isSecret) {
      const encrypted = await encryptText(await this.keyFor(chat), content);
      body.ciphertext = encrypted.ciphertext;
      body.iv = encrypted.iv;
    } else {
      body.content = content;
    }
    // The server answers every member (including us) with a message-edited event.
    await api.patch(`/api/messages/${target.id}`, body);
    this.cancelComposerContext();
  }

  async deleteMessage(msg) {
    if (!window.confirm('Delete this message for everyone?')) return;
    try {
      await api.delete(`/api/messages/${msg.id}`);
    } catch (err) {
      alert(err.message);
    }
  }

  // message-edited / message-deleted: refresh the preview and, if the chat
  // is open, swap the bubble in place. (Quotes of this message elsewhere
  // keep the text they had when rendered — they refresh on reload.)
  async applyMessageUpdate(msg) {
    const chat = this.state.chats.get(msg.chatId);
    if (!chat) return;
    this.previewCache?.delete(msg.id);
    this.state.replaceLastMessageIfSame(msg);
    if (msg.deleted && this.replyTarget && this.replyTarget.id === msg.id) this.cancelComposerContext();
    if (msg.chatId !== this.state.activeChatId) return;

    const row = document.querySelector(`[data-message-id="${msg.id}"]`);
    if (!row) return;
    try {
      row.replaceWith(await this.buildBubbleFor(msg, chat, await this.keyFor(chat)));
    } catch (err) {
      console.error('Failed to update message:', err);
    }
  }

  // ------------------------------------------------------------------
  // Blocking, leaving, notifications
  // ------------------------------------------------------------------

  isBlockedByMe(chat) {
    if (chat.isGroup) return false;
    const other = chat.participants.find((p) => p.id !== this.state.currentUser.id);
    return Boolean(other && (this.state.currentUser.blockedIds || []).includes(other.id));
  }

  // A private chat with someone I've blocked: say so and lock the composer
  // (the server would refuse the message anyway). Called when a chat opens
  // and whenever a block changes.
  applyBlockState(chat) {
    const blocked = this.isBlockedByMe(chat);
    const input = $('#message-input');
    if (!input.dataset.placeholder) input.dataset.placeholder = input.placeholder;
    input.disabled = blocked;
    input.placeholder = blocked ? 'You blocked this person' : input.dataset.placeholder;
    const form = input.closest('form');
    if (form) form.querySelectorAll('button').forEach((b) => { b.disabled = blocked; });

    $('#blocked-banner').classList.toggle('hidden', !blocked);
    if (blocked) {
      const other = chat.participants.find((p) => p.id !== this.state.currentUser.id);
      $('#blocked-banner-text').textContent = `You blocked ${nameFor(other)}.`;
    }
    this.applyTrustState(chat); // last: a pending key change keeps the composer locked
  }

  // I was removed from a group, left it, or it was deleted: it disappears here.
  dropChat(chatId) {
    const wasActive = this.state.activeChatId === chatId;
    this.state.removeChat(chatId);
    this.updateTitleBadge();
    if (wasActive) {
      this.cancelComposerContext();
      this.chat.showEmptyState();
    }
  }

  notifyNewMessage(msg, chat) {
    const note = notificationFor({
      msg,
      chat,
      myUserId: this.state.currentUser.id,
      settings: loadNotifySettings(),
      tabVisible: document.visibilityState === 'visible',
      activeChatId: this.state.activeChatId,
    });
    if (!note || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const popup = new Notification(note.title, { body: note.body, tag: note.tag, icon: msg.sender.avatarUrl });
    popup.onclick = () => {
      window.focus();
      this.openChat(msg.chatId);
      popup.close();
    };
  }

  // ------------------------------------------------------------------
  // Secret Chat key pinning
  // ------------------------------------------------------------------

  // Pins the contact's key the first time it's seen, and notices when the key
  // the server presents has CHANGED since — before any message is decrypted
  // or sent. (A change can be innocent: a new device or cleared browser data.
  // It can also be someone intercepting the chat. Only the person can tell.)
  async refreshTrustState(chat) {
    if (!chat.isSecret || chat.isGroup) return;
    const me = this.state.currentUser.id;
    const other = chat.participants.find((p) => p.id !== me);
    if (!other || !other.publicKey) return;
    try {
      const { status } = await this.trust.resolve(me, other.id, other.publicKey);
      const next = status === 'changed' ? 'changed' : 'trusted';
      if (this.trustStates.get(chat.id) !== next) forgetChatKey(chat.id); // rebuild the key ring with the right send permission
      this.trustStates.set(chat.id, next);
    } catch (err) {
      console.error('Could not check the contact key:', err);
      return;
    }
    if (chat.id === this.state.activeChatId) this.applyTrustState(chat);
  }

  // Locks the composer and shows the warning while a contact's new key is unaccepted.
  // (applyBlockState calls this last, so a re-enable after an unblock can't undo it.)
  applyTrustState(chat) {
    const changed = chat.isSecret && !chat.isGroup && this.trustStates.get(chat.id) === 'changed';
    $('#key-banner').classList.toggle('hidden', !changed);
    if (!changed) return;
    const other = chat.participants.find((p) => p.id !== this.state.currentUser.id);
    $('#key-banner-text').textContent = `${nameFor(other)}'s safety number changed.`;
    const input = $('#message-input');
    input.disabled = true;
    input.placeholder = 'Review their new key before sending';
    const form = input.closest('form');
    if (form) form.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  }

  async acceptPeerKey(chat) {
    const me = this.state.currentUser.id;
    const other = chat && chat.participants.find((p) => p.id !== me);
    if (!other || !other.publicKey) return;
    await this.trust.accept(me, other.id, other.publicKey);
    forgetChatKey(chat.id);
    this.trustStates.set(chat.id, 'trusted');
    this.applyBlockState(chat); // re-enables the composer (and re-applies any block)
    await this.openChat(chat.id); // re-render: messages under the new key can be read now
  }

  async openChat(chatId) {
    this.state.setActiveChat(chatId);
    const chat = this.state.chats.get(chatId);
    if (!chat) return;

    this.cancelComposerContext(); // a half-written reply/edit belongs to the previous chat
    this.markRead(chatId);
    this.chat.showActiveChat();
    await this.refreshTrustState(chat); // pin (first use) or detect a changed key BEFORE any message is decrypted
    this.applyBlockState(chat);
    this.renderSidebar();
    this.chat.renderHeader(chat, this.state.currentUser.id);
    this.chat.hideTyping();
    this.socket.emit('join-chat', { chatId });
    this.chat.showLoading();

    let key = null;
    if (chat.isSecret) {
      try {
        await this.ensureIdentity();
        key = await getSecretChatKey(chat, this.myIdentity.keyPair, this.state.currentUser.id);
      } catch (err) {
        this.chat.showThreadError(err.message);
        return;
      }
    }

    try {
      const history = await api.get(`/api/chats/${chatId}/messages`);
      this.chat.clearMessages();
      if (history.length === 0) {
        this.chat.showEmptyThread();
      } else {
        for (const msg of history) {
          this.chat.appendMessage(await this.buildBubbleFor(msg, chat, key));
        }
        this.oldestLoaded.set(chatId, history[0].createdAt);
        if (history.length < 30) this.reachedStart.add(chatId);
      }
      this.chat.scrollToBottom();
    } catch (err) {
      this.chat.showThreadError(err.message || 'Could not load messages.');
    }
  }

  async buildBubbleFor(msg, chat, key) {
    this.messageTexts ??= new Map(); // message id -> its plain text (for reply quotes / edit prefill)
    const me = this.state.currentUser.id;

    // Deleted: nothing to decrypt or download, and no actions.
    if (msg.deleted) {
      this.messageTexts.delete(msg.id);
      return this.chat.buildBubble(msg, { text: null, decryptFailed: false }, null, me, chat.isGroup, () => {});
    }

    let decrypted;
    if (chat.isSecret) {
      decrypted = { text: null, decryptFailed: false };
      if (msg.ciphertext) {
        try {
          decrypted = { text: await decryptText(key, msg.ciphertext, msg.iv), decryptFailed: false };
        } catch {
          decrypted = { text: null, decryptFailed: true };
        }
      }
    } else {
      decrypted = { text: msg.content || null, decryptFailed: false };
    }
    if (decrypted.text) this.messageTexts.set(msg.id, decrypted.text);
    else this.messageTexts.delete(msg.id);

    let attachmentInfo = null;
    if (msg.attachment) {
      attachmentInfo = chat.isSecret
        ? await this.prepareSecretAttachmentInfo(msg, key)
        : this.buildCloudAttachmentInfo(msg);
    }

    // For Secret Chats, `key` is captured here, tied to `chat` (the
    // message's actual chat — every caller passes the chat msg belongs
    // to), and reused for downloading instead of re-deriving it later
    // from "whatever chat happens to be open right now".
    const onDownload = chat.isSecret
      ? () => this.downloadSecretAttachment(msg, key, attachmentInfo)
      : () => this.downloadCloudAttachment(attachmentInfo);

    const extras = {
      reply: await this.replyPreview(msg, chat, key),
      seen: this.seenState(msg, chat),
      onMenu: (e) => this.openMessageMenu(e, msg),
    };
    return this.chat.buildBubble(msg, decrypted, attachmentInfo, me, chat.isGroup, onDownload, extras);
  }

  // The quote shown above a reply. Cloud: the server sent a text snippet.
  // Secret: it sent the original's ciphertext, which only we can decrypt.
  async replyPreview(msg, chat, key) {
    const reply = msg.replyTo;
    if (!reply) return null;
    const name = nameFor(reply.sender);
    if (reply.deleted) return { name, text: 'Deleted message' };

    let text = null;
    if (chat.isSecret) {
      if (reply.ciphertext && key) {
        try {
          text = await decryptText(key, reply.ciphertext, reply.iv);
        } catch {
          text = null;
        }
      }
    } else {
      text = reply.content;
    }
    if (!text) text = reply.hasAttachment ? '📎 Attachment' : 'Message';
    return { name, text: text.length > 120 ? `${text.slice(0, 120)}…` : text };
  }

  // Ticks only on my own messages in private chats: true once the other
  // person has read past it (and allows receipts), false until then.
  seenState(msg, chat) {
    const me = this.state.currentUser.id;
    if (msg.sender.id !== me || chat.isGroup) return null;
    const other = chat.participants.find((p) => p.id !== me);
    const readAt = other && chat.readBy ? chat.readBy[other.id] : null;
    return Boolean(readAt) && new Date(readAt).getTime() >= new Date(msg.createdAt).getTime();
  }

  // -------------------------------------------------------------------
  // Cloud Chat attachments — plain files, no crypto at all.
  // -------------------------------------------------------------------

  buildCloudAttachmentInfo(msg) {
    return {
      isSecret: false,
      filename: msg.attachment.filename,
      mimeType: msg.attachment.mimeType,
      isImage: !!msg.attachment.isImage,
      size: msg.attachment.size,
      url: msg.attachment.url,
      autoPreview: msg.attachment.size == null || msg.attachment.size <= this.autoDownloadLimitBytes(),
    };
  }

  downloadCloudAttachment(info) {
    const a = document.createElement('a');
    a.href = info.url;
    a.download = info.filename || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async uploadPlainFile(file) {
    const form = new FormData();
    form.append('file', file);
    return api.postForm('/api/upload', form);
  }

  // -------------------------------------------------------------------
  // Secret Chat attachments — encrypted client-side, decrypted on demand.
  // -------------------------------------------------------------------

  // Decrypts just the small metadata blob (filename/size/type) right away
  // — cheap, and it's what lets the UI show "photo.jpg · 2.3 MB" without
  // the person having to click anything first. For images specifically,
  // also eagerly decrypts the (typically small) image bytes for an inline
  // preview, Telegram-style; other file types stay lazy (decrypted only
  // when the person hits download) since they could be much larger.
  async prepareSecretAttachmentInfo(msg, key) {
    if (this.attachmentCache.has(msg.id)) return this.attachmentCache.get(msg.id);

    let meta;
    try {
      const metaJson = await decryptText(key, msg.attachment.metaCiphertext, msg.attachment.metaIv);
      meta = JSON.parse(metaJson);
    } catch (err) {
      console.error('Attachment metadata decrypt failed:', err);
      const info = { isSecret: true, metaFailed: true };
      this.attachmentCache.set(msg.id, info);
      return info;
    }

    const info = {
      isSecret: true,
      filename: meta.filename,
      mimeType: meta.mimeType,
      isImage: !!meta.isImage,
      size: meta.size,
      previewUrl: null,
      decryptedBlob: null,
    };

    if (info.isImage && (info.size == null || info.size <= this.autoDownloadLimitBytes())) {
      try {
        const bytes = await this.fetchAndDecryptFile(msg, key);
        info.decryptedBlob = new Blob([bytes], { type: info.mimeType || 'image/png' });
        info.previewUrl = URL.createObjectURL(info.decryptedBlob);
      } catch (err) {
        // Fine — buildAttachmentCard falls back to the filename+download
        // row when previewUrl is null, so this isn't a dead end for the user.
        console.error('Image preview decrypt failed:', err);
      }
    }

    this.attachmentCache.set(msg.id, info);
    return info;
  }

  // Downloads (if needed) and decrypts the actual file bytes, then saves
  // them straight to the browser's normal download flow — no new tab, no
  // "click to reveal a link, then click the link" two-step.
  async downloadSecretAttachment(msg, key, attachmentInfo) {
    let blob = attachmentInfo?.decryptedBlob;
    if (!blob) {
      const bytes = await this.fetchAndDecryptFile(msg, key);
      blob = new Blob([bytes], { type: attachmentInfo?.mimeType || 'application/octet-stream' });
      if (attachmentInfo) attachmentInfo.decryptedBlob = blob;
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = attachmentInfo?.filename || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Delay revocation — some browsers start the download asynchronously
    // and revoking immediately can cancel it before it's actually read.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // Fetches the encrypted bytes and decrypts them, with a distinct error
  // message for each stage (network vs. decrypt) instead of one generic
  // "something went wrong" — this is what actually makes a real failure
  // diagnosable instead of just visible.
  //
  // Deliberately goes through /api/attachments/:filename (a JSON response)
  // rather than fetching msg.attachment.url (a plain static file) directly.
  // A raw file URL — especially serving application/octet-stream with a
  // generic extension, which is exactly what ciphertext looks like — is
  // precisely the pattern download-manager browser extensions (IDM and
  // similar) watch for and hijack, intercepting the request before this
  // function ever sees the response body. A JSON API response doesn't
  // look like a downloadable file to anything, so there's nothing to grab.
  async fetchAndDecryptFile(msg, key) {
    const filename = msg.attachment.url.split('/').pop();

    let data;
    try {
      ({ data } = await api.get(`/api/attachments/${filename}`));
    } catch (err) {
      throw new Error(err.message || 'Could not reach the server to download this file.');
    }

    const cipherBuffer = b64ToBuf(data);
    try {
      return await decryptBytes(key, cipherBuffer, msg.attachment.fileIv);
    } catch (err) {
      console.error('decryptBytes failed:', err);
      throw new Error('Could not decrypt this file — the key or the stored data may not match.');
    }
  }

  async encryptAndUploadFile(file, key) {
    const fileBuffer = await file.arrayBuffer();
    const { ciphertext: fileCipher, iv: fileIv } = await encryptBytes(key, fileBuffer);

    const meta = {
      filename: file.name,
      mimeType: file.type,
      isImage: file.type.startsWith('image/'),
      size: file.size,
    };
    const { ciphertext: metaCiphertext, iv: metaIv } = await encryptText(key, JSON.stringify(meta));

    const form = new FormData();
    form.append('file', new Blob([fileCipher], { type: 'application/octet-stream' }), 'encrypted.bin');
    form.append('fileIv', fileIv);
    form.append('metaCiphertext', metaCiphertext);
    form.append('metaIv', metaIv);

    return api.postForm('/api/upload', form);
  }

  // Infinite scroll: fetch older messages when scrolled near the top.
  wireMessagesScroll() {
    $('#messages').addEventListener('scroll', async (e) => {
      const el = e.currentTarget;
      const chatId = this.state.activeChatId;
      if (!chatId || el.scrollTop > 40 || this.reachedStart.has(chatId)) return;

      const oldestMsgEl = el.querySelector('[data-message-id]');
      if (!oldestMsgEl) return;

      const prevHeight = el.scrollHeight;
      try {
        const older = await api.get(
          `/api/chats/${chatId}/messages?before=${encodeURIComponent(oldestMsgEl.dataset.messageId)}`
        );
        if (older.length === 0) {
          this.reachedStart.add(chatId);
          return;
        }
        const chat = this.state.chats.get(chatId);
        let key = null;
        if (chat.isSecret) {
          await this.ensureIdentity();
          key = await getSecretChatKey(chat, this.myIdentity.keyPair, this.state.currentUser.id);
        }
        const nodes = [];
        for (const msg of older) nodes.push(await this.buildBubbleFor(msg, chat, key));
        nodes.forEach((node) => this.chat.prependMessage(node));
        this.oldestLoaded.set(chatId, older[0].createdAt);
        el.scrollTop = el.scrollHeight - prevHeight;
      } catch (err) {
        console.error('Failed to load older messages', err);
      }
    });
  }

  // -------------------------------------------------------------------
  // Composer
  // -------------------------------------------------------------------

  wireComposer() {
    const fileInput = $('#file-input');
    fileInput.addEventListener('change', () => {
      const file = fileInput.files[0];
      if (!file) return;
      this.pendingFile = file;
      $('#attachment-preview-name').textContent = `${file.name} · ${formatFileSize(file.size)}`;
      $('#attachment-preview').classList.remove('hidden');
    });

    $('#attachment-remove').addEventListener('click', () => {
      this.pendingFile = null;
      fileInput.value = '';
      $('#attachment-preview').classList.add('hidden');
    });

    $('#composer').addEventListener('submit', (e) => this.handleSend(e));

    const messageInput = $('#message-input');
    messageInput.addEventListener('input', () => {
      messageInput.style.height = 'auto';
      messageInput.style.height = `${Math.min(messageInput.scrollHeight, 128)}px`;

      const chatId = this.state.activeChatId;
      if (!chatId) return;
      this.socket.emit('typing', { chatId });
      clearTimeout(this.typingTimeout);
      this.typingTimeout = setTimeout(() => this.socket.emit('stop-typing', { chatId }), 1200);
    });

    messageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('#composer').requestSubmit();
      }
    });

    this.wireMessagesScroll();
  }

  async handleSend(e) {
    e.preventDefault();
    const chatId = this.state.activeChatId;
    const chat = this.state.chats.get(chatId);
    if (!chatId || !chat) return;

    const input = $('#message-input');
    const content = input.value.trim();
    const file = this.pendingFile;
    if (!content && !file) return;

    const sendBtn = e.target.querySelector('button[type="submit"]');
    sendBtn.disabled = true;

    try {
      // Editing an existing message: text only, via the REST endpoint.
      if (this.editTarget) {
        if (content) await this.submitEdit(chat, content);
        return;
      }

      const payload = { chatId };
      if (this.replyTarget) payload.replyTo = this.replyTarget.id;

      if (chat.isSecret) {
        await this.ensureIdentity();
        const key = await getSecretChatKey(chat, this.myIdentity.keyPair, this.state.currentUser.id);

        if (content) {
          const encrypted = await encryptText(key, content);
          payload.ciphertext = encrypted.ciphertext;
          payload.iv = encrypted.iv;
        }
        if (file) payload.attachment = await this.encryptAndUploadFile(file, key);
      } else {
        if (content) payload.content = content;
        if (file) payload.attachment = await this.uploadPlainFile(file);
      }

      await new Promise((resolve, reject) => {
        this.socket.emit('send-message', payload, (ack) => {
          if (ack && ack.error) reject(new Error(ack.error));
          else resolve();
        });
      });

      input.value = '';
      input.style.height = 'auto';
      this.clearReply();
      this.pendingFile = null;
      $('#file-input').value = '';
      $('#attachment-preview').classList.add('hidden');
      this.socket.emit('stop-typing', { chatId });
    } catch (err) {
      alert(err.message);
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  }

  // -------------------------------------------------------------------
  // Socket events
  // -------------------------------------------------------------------

  wireSockets() {
    this.socket.on('new-message', async (msg) => {
      const chat = this.state.chats.get(msg.chatId);
      if (chat) this.state.updateChatLastMessage(msg.chatId, msg);

      // Unread bookkeeping: someone else's message in the chat I'm looking
      // at (tab visible) is read at once; anywhere else it adds to the badge.
      if (msg.sender.id !== this.state.currentUser.id) {
        if (msg.chatId === this.state.activeChatId && document.visibilityState === 'visible') this.markRead(msg.chatId);
        else this.state.bumpUnread(msg.chatId);
      }
      if (chat) this.notifyNewMessage(msg, chat);

      if (msg.chatId === this.state.activeChatId) {
        try {
          let key = null;
          if (chat.isSecret) {
            await this.ensureIdentity();
            key = await getSecretChatKey(chat, this.myIdentity.keyPair, this.state.currentUser.id);
          }
          this.chat.appendMessage(await this.buildBubbleFor(msg, chat, key));
        } catch (err) {
          console.error('Failed to render incoming message:', err);
        }
        if (msg.sender.id !== this.state.currentUser.id) this.chat.hideTyping();
      }
    });

    this.socket.on('chat-removed', ({ chatId }) => this.dropChat(chatId));

    this.socket.on('chat-created', (chat) => {
      if (this.state.chats.has(chat.id)) return;
      this.state.upsertChat(chat);
      this.socket.emit('join-chat', { chatId: chat.id });
    });

    this.socket.on('typing', ({ chatId, userId }) => {
      if (chatId !== this.state.activeChatId || userId === this.state.currentUser.id) return;
      const chat = this.state.chats.get(chatId);
      const user = chat ? chat.participants.find((p) => p.id === userId) : null;
      this.chat.showTyping(user ? nameFor(user) : 'Someone');

      clearTimeout(this.typingHideTimers.get(userId));
      this.typingHideTimers.set(userId, setTimeout(() => this.chat.hideTyping(), 3000));
    });

    this.socket.on('stop-typing', ({ chatId, userId }) => {
      if (chatId !== this.state.activeChatId) return;
      clearTimeout(this.typingHideTimers.get(userId));
      this.chat.hideTyping();
    });

    this.socket.on('message-edited', (msg) => this.applyMessageUpdate(msg));
    this.socket.on('message-deleted', (msg) => this.applyMessageUpdate(msg));

    this.socket.on('chat-read', ({ chatId, userId, at }) => {
      this.state.markReadBy(chatId, userId, at);
      const chat = this.state.chats.get(chatId);
      if (chat && !chat.isGroup && chatId === this.state.activeChatId) this.chat.updateSeenTicks(at);
    });

    this.socket.on('chat-updated', (chat) => {
      this.state.updateChat(chat);
      if (chat.id === this.state.activeChatId) this.chat.renderHeader(chat, this.state.currentUser.id);
    });

    this.socket.on('user-updated', (user) => {
      this.state.applyUserUpdate(user);
      // A contact whose public key just changed: re-check every Secret Chat with them at once.
      this.state.chats.forEach((secretChat) => {
        if (secretChat.isSecret && !secretChat.isGroup && secretChat.participants.some((p) => p.id === user.id)) {
          this.refreshTrustState(secretChat);
        }
      });
      const active = this.state.getActiveChat();
      if (active) this.chat.renderHeader(active, this.state.currentUser.id);
    });

    this.socket.on('user-online', ({ userId }) => this.applyPresence(userId, true, null));
    this.socket.on('user-offline', ({ userId, lastSeen }) => this.applyPresence(userId, false, lastSeen));
  }

  applyPresence(userId, isOnline, lastSeen) {
    this.state.updatePresence(userId, isOnline, lastSeen);
    document.querySelectorAll(`[data-presence-for="${userId}"]`).forEach((dot) => {
      dot.classList.toggle('bg-harmony', isOnline);
      dot.classList.toggle('bg-slate/60', !isOnline);
    });
    this.chat.updateHeaderStatus(userId, isOnline, lastSeen);
  }

  // -------------------------------------------------------------------
  // "New chat" / "New secret chat" / "New group" modals
  // -------------------------------------------------------------------

  wireModals() {
    // Both the "New direct chat" and "New secret chat" buttons open the
    // same modal (see ModalView's generic [data-open-modal] handler) —
    // this just also records which kind of chat this trip through the
    // modal will create.
    document.querySelectorAll('[data-open-modal="new-chat-modal"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.chatModalMode = btn.dataset.mode || 'cloud';
        const isSecret = this.chatModalMode === 'secret';
        $('#new-chat-modal-title').textContent = isSecret ? 'New secret chat' : 'New direct chat';
        $('#new-chat-modal-hint').classList.toggle('hidden', !isSecret);
      });
    });

    this.debouncedUserSearch($('#user-search-input'), (users) => {
      this.modal.renderUserSearchResults(users, (user) => this.startPrivateChat(user));
    });

    this.debouncedUserSearch($('#group-user-search-input'), (users) => {
      const filtered = users.filter((u) => !this.groupSelected.has(u.username));
      this.modal.renderGroupUserSearchResults(filtered, (user) => this.addGroupMember(user));
    });

    $('#create-group-btn').addEventListener('click', () => this.createGroup());
  }

  addGroupMember(user) {
    this.groupSelected.set(user.username, user);
    this.renderGroupSelected();
    $('#group-user-search-input').value = '';
    $('#group-user-search-results').innerHTML = '';
  }

  removeGroupMember(username) {
    this.groupSelected.delete(username);
    this.renderGroupSelected();
  }

  renderGroupSelected() {
    this.modal.renderGroupSelected(this.groupSelected, (username) => this.removeGroupMember(username));
  }

  debouncedUserSearch(inputEl, onResults) {
    let handle;
    inputEl.addEventListener('input', () => {
      clearTimeout(handle);
      const q = inputEl.value.trim();
      if (!q) return onResults([]);
      handle = setTimeout(async () => {
        try {
          onResults(await api.get(`/api/users/search?q=${encodeURIComponent(q)}`));
        } catch (err) {
          console.error('User search failed:', err);
        }
      }, 250);
    });
  }

  async startPrivateChat(user) {
    const isSecret = this.chatModalMode === 'secret';
    try {
      if (isSecret) await this.ensureIdentity(); // make sure WE have a key before attempting a secret chat
      const chat = await api.post('/api/chats/private', { username: user.username, isSecret });
      this.state.upsertChat(chat);
      this.socket.emit('join-chat', { chatId: chat.id });
      this.modal.closeNewChatModal();
      this.openChat(chat.id);
    } catch (err) {
      alert(err.message);
    }
  }

  // Groups are always Cloud Chats — see server/controllers/chatController.js.
  async createGroup() {
    const name = $('#group-name-input').value.trim();
    if (!name) return alert('Give the group a name first.');
    if (this.groupSelected.size === 0) return alert('Add at least one member.');

    try {
      const usernames = Array.from(this.groupSelected.keys());
      const chat = await api.post('/api/chats/group', { name, usernames });

      this.state.upsertChat(chat);
      this.socket.emit('join-chat', { chatId: chat.id });
      this.modal.closeNewGroupModal();
      this.groupSelected.clear();
      this.openChat(chat.id);
      if (chat.skipped && chat.skipped.length) {
        alert(`Group created, but couldn't add: ${chat.skipped.map((s) => s.username).join(', ')} (blocked, or their privacy settings).`);
      }
    } catch (err) {
      alert(err.message);
    }
  }

  // -------------------------------------------------------------------

  wireSidebarFilter() {
    $('#chat-filter').addEventListener('input', () => this.renderSidebar());
  }
}
