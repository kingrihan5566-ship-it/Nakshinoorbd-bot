// Nakshi Noor merchant bot (Telegram webhook).
// Netlify variables: BOT_TOKEN, FIREBASE_KEY, SETUP_SECRET (long, letters and numbers only)
import crypto from "node:crypto";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PORTAL = "https://marchant-nakshinoor.netlify.app";
const REGISTER = "Register as Merchant";
const LOGIN = "Login / My status";
const MENU = { keyboard: [[REGISTER, LOGIN]], resize_keyboard: true };
const NONE = { remove_keyboard: true };
const TEXT_STEPS = {
  shop: [2, 60, "owner", "Your name?"],
  owner: [2, 60, "address", "Shop address?"],
  address: [8, 300, "email", "Your email?"],
};
let db;

function start() {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_KEY)) });
  db = getFirestore();
}

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(method + ": " + json.description);
  return json.result;
}

const say = (chat, text, keyboard) =>
  tg("sendMessage", { chat_id: chat, text, reply_markup: keyboard });

const find = async (field, value) =>
  (await db.collection("merchants").where(field, "==", value).limit(2).get()).docs;

function normPhone(p) {
  const n = String(p || "").replace(/[\s-]/g, "").replace(/^\+?88/, "");
  return /^01[3-9]\d{8}$/.test(n) ? n : "";
}

const status = (chat, m) =>
  say(chat, `Shop: ${m.shopName}\nStatus: ${m.status || "pending"}\nPortal: ${PORTAL}`, MENU);

// Picks the largest Telegram photo size that fits the database limit.
async function dataUrl(sizes, limit) {
  const max = Math.floor((limit - 30) * 0.75);
  const pick = sizes.filter((s) => s.file_size <= max).pop();
  if (!pick) throw new Error("Photo too large");
  const file = await tg("getFile", { file_id: pick.file_id });
  const res = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`);
  if (!res.ok) throw new Error("Photo download failed");
  return "data:image/jpeg;base64," + Buffer.from(await res.arrayBuffer()).toString("base64");
}

async function handle(msg) {
  const chat = msg.chat.id;
  const uid = msg.from.id;
  const text = (msg.text || "").trim();
  const ref = db.collection("botSessions").doc(String(uid));

  if (text === "/start" || text === "/cancel") {
    await ref.delete();
    return say(chat, "Welcome to Nakshi Noor merchants!", MENU);
  }

  if (text === REGISTER || text === LOGIN) {
    const mine = await find("telegramId", uid);
    if (mine.length) return status(chat, mine[0].data());
    if (text === REGISTER) {
      const portal = (await db.doc("settings/merchantPortal").get()).data() || {};
      if (portal.open === false) return say(chat, portal.message || "The merchant portal is closed now.", MENU);
    }
    await ref.set({ step: "phone", mode: text === LOGIN ? "login" : "register" });
    return say(chat, "Tap the button to share your phone number.", {
      keyboard: [[{ text: "Share my phone number", request_contact: true }]], resize_keyboard: true,
    });
  }

  const s = (await ref.get()).data();
  if (!s) return say(chat, "Please choose from the menu.", MENU);

  if (s.step === "phone") {
    if (!msg.contact || msg.contact.user_id !== uid) return say(chat, "Please share your own number with the button.");
    const phone = normPhone(msg.contact.phone_number);
    const found = phone ? await find("phone", phone) : [];
    if (!phone || s.mode === "login") {
      await ref.delete();
      if (found.length !== 1 || found[0].data().telegramId)
        return say(chat, "I could not link an account. Register, or contact NakshiNoor.", MENU);
      await found[0].ref.update({ telegramId: uid });
      return status(chat, found[0].data());
    }
    if (found.length) {
      await ref.delete();
      return say(chat, `This number already has an account. Tap ${LOGIN}.`, MENU);
    }
    await ref.update({ step: "shop", phone });
    return say(chat, "Shop name?", NONE);
  }

  if (TEXT_STEPS[s.step]) {
    const [low, high, next, question] = TEXT_STEPS[s.step];
    if (text.length < low || text.startsWith("/")) return say(chat, `Please write at least ${low} characters.`);
    await ref.update({ step: next, [s.step]: text.slice(0, high) });
    return say(chat, question);
  }

  if (s.step === "email") {
    const email = text.toLowerCase();
    if (email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return say(chat, "Enter a valid email.");
    await ref.update({ step: "photo", email });
    return say(chat, "Send your own photo.");
  }

  if (!msg.photo) return say(chat, "Please send a photo (not a file).");

  if (s.step === "photo") {
    await ref.update({ step: "nid", photo: await dataUrl(msg.photo, 120000) });
    return say(chat, "Send a clear photo of your NID card.");
  }

  const nid = await dataUrl(msg.photo, 700000);
  if ((await find("phone", s.phone)).length) {
    await ref.delete();
    return say(chat, "This number already has an account.", MENU);
  }
  let user;
  try {
    // Random password: the merchant sets their own with "Forgot password" on the portal.
    user = await getAuth().createUser({
      email: s.phone + "@merchant.nakshinoor.com",
      password: crypto.randomBytes(24).toString("base64url"),
    });
  } catch (e) {
    if (e.code !== "auth/email-already-exists") throw e;
    await ref.delete();
    return say(chat, "This number already has a login. Use the portal.", MENU);
  }
  const createdAt = FieldValue.serverTimestamp();
  const batch = db.batch();
  batch.set(db.collection("merchants").doc(user.uid), {
    shopName: s.shop, ownerName: s.owner, phone: s.phone, email: s.email,
    address: s.address, status: "pending", createdAt, telegramId: uid,
  });
  batch.set(db.collection("merchantDocs").doc(user.uid), { photo: s.photo, nid, createdAt });
  batch.delete(ref);
  try {
    await batch.commit();
  } catch (e) {
    await getAuth().deleteUser(user.uid);
    throw e;
  }
  return say(chat, `Submitted. Waiting for approval.\nFor the website, open ${PORTAL}, tap Forgot password and set your password.`, MENU);
}

export default async (req) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret) return new Response("SETUP_SECRET missing", { status: 500 });
  const url = new URL(req.url);

  // Open once in the browser to connect Telegram: ?setup=YOUR_SETUP_SECRET
  if (req.method === "GET") {
    if (url.searchParams.get("setup") !== secret) return new Response("Not found", { status: 404 });
    await tg("setWebhook", {
      url: url.origin + url.pathname, secret_token: secret, allowed_updates: ["message"],
    });
    return new Response("Bot connected.");
  }

  if (req.headers.get("x-telegram-bot-api-secret-token") !== secret)
    return new Response("Forbidden", { status: 403 });
  const msg = (await req.json()).message;
  if (msg?.chat.type === "private") {
    try {
      start();
      await handle(msg);
    } catch (e) {
      console.error(e.message);
      await say(msg.chat.id, "Something went wrong. Please try again.").catch(() => {});
    }
  }
  return new Response("ok");
};
