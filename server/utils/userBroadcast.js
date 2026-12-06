const Chat = require('../models/Chat');
const { serializeUser } = require('./serialize');

// Tells everyone this person already shares a chat with that something
// about their profile changed — a new display name or avatar, or (important
// for Secret Chats) a new encryption key. Each person gets THEIR OWN view
// of the user (privacy settings and blocks apply per viewer). Without this,
// nobody would see the change until they happened to reload.
async function broadcastUserUpdate(req, updatedUser) {
  const io = req.app.get('io');
  if (!io) return;

  const chats = await Chat.find({ participants: updatedUser._id }).select('participants');
  const recipientIds = new Set();
  chats.forEach((chat) =>
    chat.participants.forEach((p) => {
      const id = p.toString();
      if (id !== updatedUser._id.toString()) recipientIds.add(id);
    })
  );
  recipientIds.forEach((id) => io.to(`user:${id}`).emit('user-updated', serializeUser(updatedUser, id)));
}

module.exports = { broadcastUserUpdate };
