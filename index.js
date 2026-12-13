import express from "express";
import http from "http";
import crypto from "crypto";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import mongoose from "mongoose";
import { Server } from "socket.io";
import User from "./models/user.model.js";
import Booking from "./models/booking.model.js";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

dotenv.config();

const isRedisConfigured =
  Boolean(process.env.UPSTASH_REDIS_REST_URL) &&
  Boolean(process.env.UPSTASH_REDIS_REST_TOKEN);

const httpLimiter = isRedisConfigured
  ? new Ratelimit({
      redis: Redis.fromEnv(),
      limiter: Ratelimit.slidingWindow(100, "1 m"),
      analytics: true,
      prefix: "ridenest:socket-http",
    })
  : null;

const port = process.env.PORT || 6000;
const mongodbUrl = process.env.MONGODB_URL;

const connectDb = async () => {
  try {
    await mongoose.connect(mongodbUrl);
    console.log("db connected");
  } catch (error) {
    console.log("db error");
  }
};

const app = express();
app.use(helmet());
app.use(
  cors({
    origin: process.env.NEXT_BASE_URL,
    methods: ["GET", "POST"],
  }),
);
app.use(express.json());

const verifyInternalSecret = (req, res, next) => {
  const secret = process.env.SOCKET_INTERNAL_SECRET;
  if (!secret || req.headers["x-socket-secret"] !== secret) {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }
  next();
};

const limitHttpEmit = async (req, res, next) => {
  if (!httpLimiter) return next();

  try {
    const forwarded = req.headers["x-forwarded-for"];
    const ip =
      (typeof forwarded === "string" && forwarded.split(",")[0]?.trim()) ||
      req.ip ||
      "127.0.0.1";

    const { success, limit, remaining, reset } = await httpLimiter.limit(ip);

    if (!success) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((reset - Date.now()) / 1000),
      );
      return res
        .status(429)
        .set({
          "Retry-After": String(retryAfterSeconds),
          "X-RateLimit-Limit": String(limit),
          "X-RateLimit-Remaining": String(remaining),
          "X-RateLimit-Reset": String(reset),
        })
        .json({ success: false, message: "Too many emit requests " });
    }
  } catch (error) {
    console.error("Socket HTTP rate limit error (failing open): ", error);
  }

  next();
};

function verifySocketJwt(token) {
  const secret = process.env.SOCKET_JWT_SECRET;
  if (!secret || typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();

  let actualSig;
  try {
    actualSig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }

  if (
    actualSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(actualSig, expectedSig)
  ) {
    return null;
  }

  try {
    const header = JSON.parse(
      Buffer.from(headerB64, "base64url").toString("utf8"),
    );
    if (header?.alg !== "HS256") return null;

    const payload = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    );
    const now = Math.floor(Date.now() / 1000);
    if (!payload?.id || typeof payload.exp !== "number" || payload.exp <= now) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: process.env.NEXT_BASE_URL,
  },
});

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  const decoded = verifySocketJwt(token);
  if (!decoded) {
    return next(new Error("Unauthorized"));
  }
  socket.userId = String(decoded.id);
  socket.userRole = decoded.role;
  socket.rideRoles = new Map();
  next();
});

app.post("/emit", verifyInternalSecret, limitHttpEmit, async (req, res) => {
  const { event, userId, data } = req.body;

  try {
    const user = await User.findById(userId);
    if (user?.socketId) {
      io.to(user.socketId).emit(event, data);
    }
    return res.json({ success: true });
  } catch (error) {
    return res.json({ success: false });
  }
});

app.post("/emit-all", verifyInternalSecret, limitHttpEmit, (req, res) => {
  const { event, data } = req.body;
  try {
    io.emit(event, data);
    return res.json({ success: true });
  } catch (error) {
    return res.json({ success: false });
  }
});

app.post("/emit-room", verifyInternalSecret, limitHttpEmit, (req, res) => {
  const { room, event, data } = req.body;
  try {
    io.to(room).emit(event, data);
    return res.json({ success: true });
  } catch (error) {
    return res.json({ success: false });
  }
});

const canEmit = (socket, eventName, cooldownMs) => {
  if (!socket._lastAt) socket._lastAt = {};
  const now = Date.now();
  const prev = socket._lastAt[eventName] || 0;

  if (now - prev < cooldownMs) return false;
  socket._lastAt[eventName] = now;
  return true;
};

io.on("connection", (socket) => {
  socket.on("identity", async () => {
    if (!canEmit(socket, "identity", 2000)) return;
    try {
      await User.findByIdAndUpdate(socket.userId, {
        socketId: socket.id,
        isOnline: true,
      });

      // A disconnect may happen while the identity write is in flight.
      // Clear only this socket's session so a newer connection is not affected.
      if (!socket.connected) {
        await User.findOneAndUpdate(
          { _id: socket.userId, socketId: socket.id },
          { $set: { socketId: null, isOnline: false } },
        );
      }
    } catch (error) {
      console.error("identity error:", error);
    }
  });

  socket.on("update-location", async ({ latitude, longitude } = {}) => {
    if (
      typeof latitude !== "number" ||
      typeof longitude !== "number" ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      !canEmit(socket, "update-location", 3000)
    ) {
      return;
    }

    try {
      await User.findByIdAndUpdate(socket.userId, {
        location: {
          type: "Point",
          coordinates: [longitude, latitude],
        },
      });
    } catch (error) {
      console.error("update-location error: ", error);
    }
  });

  socket.on("join-ride", async (bookingId) => {
    if (
      typeof bookingId !== "string" ||
      !mongoose.Types.ObjectId.isValid(bookingId) ||
      !canEmit(socket, "join-ride", 500)
    ) {
      return;
    }

    try {
      const booking = await Booking.findById(bookingId)
        .select("user driver")
        .lean();
      if (!booking) return;

      const isUser = String(booking.user) === socket.userId;
      const isDriver = String(booking.driver) === socket.userId;
      if (!isUser && !isDriver) return;

      socket.rideRoles.set(bookingId, isDriver ? "driver" : "user");
      socket.join(`ride-${bookingId}`);
    } catch (error) {
      console.error("join-ride error:", error);
    }
  });

  socket.on(
    "driver-location-update",
    async ({ bookingId, latitude, longitude } = {}) => {
      if (
        typeof bookingId !== "string" ||
        !mongoose.Types.ObjectId.isValid(bookingId) ||
        typeof latitude !== "number" ||
        typeof longitude !== "number" ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180 ||
        !canEmit(socket, "driver-location-update", 2000)
      ) {
        return;
      }

      let roleInRide = socket.rideRoles.get(bookingId);
      if (!roleInRide) {
        try {
          const booking = await Booking.findById(bookingId)
            .select("driver")
            .lean();
          if (booking && String(booking.driver) === socket.userId) {
            roleInRide = "driver";
            socket.rideRoles.set(bookingId, "driver");
          }
        } catch {
          return;
        }
      }

      if (roleInRide !== "driver") return;

      io.to(`ride-${bookingId}`).emit("driver-location", {
        latitude,
        longitude,
      });
    },
  );

  socket.on("chat-message", (data) => {
    if (
      !data?.bookingId ||
      typeof data.bookingId !== "string" ||
      !mongoose.Types.ObjectId.isValid(data.bookingId) ||
      !socket.rooms.has(`ride-${data.bookingId}`) ||
      !canEmit(socket, "chat-message", 400)
    ) {
      return;
    }

    const roleInRide = socket.rideRoles.get(data.bookingId);
    io.to(`ride-${data.bookingId}`).emit("chat-message", {
      ...data,
      sender: roleInRide ?? data.sender,
    });
  });

  socket.on("disconnect", async () => {
    if (!socket.userId) return;
    try {
      // Do not let an older tab/device disconnect mark a newer socket offline.
      await User.findOneAndUpdate(
        { _id: socket.userId, socketId: socket.id },
        { $set: { socketId: null, isOnline: false } },
      );
    } catch (error) {
      console.error("disconnect error:", error);
    }
  });
});

// Do not accept traffic until MongoDB is ready. A failed connection exits so
// the process manager can restart the service instead of serving a broken app.
const startServer = async () => {
  if (!mongodbUrl) {
    throw new Error("MONGODB_URL is not configured");
  }

  await mongoose.connect(mongodbUrl);
  console.log("db connected");

  server.listen(port, () => {
    console.log(`server is started ${port}`);
  });
};

startServer().catch((error) => {
  console.error("Socket server startup failed:", error);
  process.exit(1);
});
