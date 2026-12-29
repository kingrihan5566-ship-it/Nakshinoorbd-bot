// Nakshi Noor merchant bot (Telegram webhook).
// Netlify variables: BOT_TOKEN, FIREBASE_KEY, SETUP_SECRET (letters and numbers only), IMGBB_KEY
import crypto from "node:crypto";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PORTAL = "https://marchant-nakshinoor.netlify.app";
const REGISTER = "Register as Merchant";
const LOGIN = "Login / My status";
const M = { list: "My products", add: "Add product", orders: "My orders", sales: "My sales", pause: "Pause shop", open: "Open shop", low: "Low stock", ship: "Orders to ship", account: "My account" };
const LOGOUT = "Logout";
const GUEST = { keyboard: [[REGISTER, LOGIN]], resize_keyboard: true };
const MENU = { keyboard: [[M.list, M.add], [M.orders, M.sales], [M.pause, M.open], [M.low, M.ship], [M.account, LOGOUT]], resize_keyboard: true };
const loggedIn = (m) => m && m.status === "active" && !m.botLoggedOut;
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
  say(chat, `Shop: ${m.shopName}\nStatus: ${m.status || "pending"}\nPortal: ${PORTAL}` +
    (m.status === "active" ? "" : "\nThe dashboard opens when your account is active."),
    m.status === "active" ? MENU : GUEST);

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

const touchCatalog = () =>
  db.doc("settings/site").set({ catalogVersion: Date.now() }, { merge: true });
const buttons = (rows) => ({ inline_keyboard: rows.map((r) => r.map(([text, callback_data]) => ({ text, callback_data }))) });
const num = (t) => (/^\d+$/.test(t) ? Number(t) : NaN);

async function approved(chat, uid) {
  const d = (await find("telegramId", uid))[0];
  if (d && loggedIn(d.data())) return { id: d.id, ...d.data() };
  await say(chat, "Please log in with an active merchant account.", GUEST);
  return null;
}

async function myOrders(id) {
  const snap = await db.collection("orders").where("merchantIds", "array-contains", id).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
}
const info = (o, id) => o.mInfo?.[id] || { status: "new", courier: "", trackingNo: "" };
const lines = (o, id) => (o.items || []).filter((l) => l.merchantId === id);
const total = (o, id) => lines(o, id).reduce((a, l) => a + Number(l.price) * Number(l.qty), 0);
const stopped = (o) => ["cancelled", "refunded"].includes(o.status);

async function menu(chat, uid, text, ref) {
  await ref.delete();
  const me = await approved(chat, uid);
  if (!me) return;
  if (text === M.add) {
    await ref.set({ step: "pname" });
    return say(chat, "Product name? (/cancel to stop)", NONE);
  }
  if (text === M.pause || text === M.open) {
    await db.collection("merchants").doc(me.id).update({ paused: text === M.pause });
    await touchCatalog();
    return say(chat, text === M.pause ? "Shop paused. Customers cannot see your products." : "Shop is open.", MENU);
  }
  if (text === M.low) {
    const snap = await db.collection("products").where("merchantId", "==", me.id).get();
    const low = snap.docs.filter((d) => Number(d.data().stock) <= 3).slice(0, 15);
    if (!low.length) return say(chat, "All products have more than 3 in stock.", MENU);
    for (const d of low)
      await say(chat, `${d.data().name}: ${d.data().stock} left`, buttons([[["Change stock", `p:stock:${d.id}`]]]));
    return;
  }
  if (text === M.account) return status(chat, me);
  if (text === M.list) {
    const snap = await db.collection("products").where("merchantId", "==", me.id).get();
    if (snap.empty) return say(chat, "No products yet.", MENU);
    for (const d of snap.docs.slice(0, 15)) {
      const p = d.data();
      await say(chat, `${p.name}\nPrice: ${p.price} | Stock: ${p.stock}${p.hidden ? " | Hidden" : ""}`,
        buttons([[["Change price", `p:price:${d.id}`], ["Change stock", `p:stock:${d.id}`]],
                 [[p.hidden ? "Show" : "Hide", `p:hide:${d.id}`]]]));
    }
    if (snap.size > 15) await say(chat, `Showing 15 of ${snap.size}. See the rest on the portal.`);
    return;
  }
  const all = await myOrders(me.id);
  if (text === M.sales) {
    const good = all.filter((o) => !stopped(o) && info(o, me.id).status !== "cancelled");
    const today = Math.floor((Date.now() / 1000 + 21600) / 86400) * 86400 - 21600; // midnight in Dhaka
    const row = (label, from) => {
      const o = good.filter((x) => (x.createdAt?.seconds || 0) >= from);
      return `${label}: ${o.length} orders, ৳${o.reduce((a, x) => a + total(x, me.id), 0)}`;
    };
    return say(chat, [row("Today", today), row("Last 7 days", today - 6 * 86400),
      row("Last 30 days", today - 29 * 86400), row("All time", 0)].join("\n"), MENU);
  }
  const list = all.filter((o) => !info(o, me.id).hidden && (text !== M.ship ||
    (!stopped(o) && !["shipped", "delivered", "cancelled"].includes(info(o, me.id).status)))).slice(0, 10);
  if (!list.length) return say(chat, "No orders yet.", MENU);
  for (const o of list) {
    const pay = o.method === "cod" ? "Cash on delivery" : o.paymentStatus === "paid" ? "Paid online" : "Online, NOT paid";
    const items = lines(o, me.id).map((l) => `${l.name}${l.size ? " (" + l.size + ")" : ""} x${l.qty}`).join("\n");
    await say(chat, `Order ${o.orderNo}\n${o.name}\n${o.phone}\n${o.address}\n${items}\nTotal: ৳${total(o, me.id)}\n${pay}\nStatus: ${stopped(o) ? o.status : info(o, me.id).status}`,
      stopped(o) ? undefined : buttons([[["Confirmed", `o:confirmed:${o.id}`], ["Shipped", `o:shipped:${o.id}`]],
                                        [["Delivered", `o:delivered:${o.id}`], ["Cancel", `o:askcancel:${o.id}`]]]));
  }
}

async function tap(q) {
  await tg("answerCallbackQuery", { callback_query_id: q.id });
  const chat = q.from.id;
  const me = await approved(chat, chat);
  if (!me) return;
  const [type, action, id] = q.data.split(":");
  const ref = db.collection(type === "o" ? "orders" : "products").doc(id);
  const d = (await ref.get()).data();
  if (type === "o") {
    if (!d?.merchantIds?.includes(me.id) || stopped(d)) return say(chat, "This order cannot be changed.");
    if (action === "shipped" && d.method === "online" && d.paymentStatus !== "paid")
      return say(chat, "This online order is not paid yet. Use the portal if you still want to ship it.");
    if (action === "askcancel")
      return say(chat, `Cancel order ${d.orderNo}?`, buttons([[["Yes, cancel it", `o:cancelled:${id}`]]]));
    const old = info(d, me.id);
    await ref.update({ [`mInfo.${me.id}`]: { ...old, status: action } });
    return say(chat, `Order ${d.orderNo}: ${action}`);
  }
  if (d?.merchantId !== me.id) return say(chat, "Product not found.");
  if (action === "hide") {
    await ref.update({ hidden: !d.hidden });
    await touchCatalog();
    return say(chat, `${d.name}: ${d.hidden ? "now showing" : "hidden"}`);
  }
  await db.collection("botSessions").doc(String(chat)).set({ step: "edit", field: action, id });
  return say(chat, `New ${action} for ${d.name}? Numbers only.`);
}

// Steps for adding or editing a product.
async function product(msg, s, ref, text) {
  const chat = msg.chat.id;
  const me = await approved(chat, msg.from.id);
  if (!me) return ref.delete();
  if (s.step === "edit") {
    const n = num(text);
    if (!(n >= (s.field === "price" ? 1 : 0) && n <= 1e7)) return say(chat, "Enter a valid number.");
    const doc = db.collection("products").doc(s.id);
    const p = (await doc.get()).data();
    if (p?.merchantId !== me.id) return ref.delete();
    await doc.update(s.field === "price" ? { price: n, ...(p.oldPrice <= n ? { oldPrice: 0 } : {}) } : { stock: n });
    await touchCatalog();
    await ref.delete();
    return say(chat, "Saved.", MENU);
  }
  if (s.step === "pphoto") {
    if (!msg.photo) return say(chat, "Please send a photo (not a file).");
    const b64 = (await dataUrl(msg.photo, 700000)).split(",")[1];
    const res = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_KEY}`,
      { method: "POST", body: new URLSearchParams({ image: b64 }) });
    const json = await res.json();
    if (!json.success) throw new Error("Image upload failed");
    await db.collection("products").add({
      name: s.pname, category: s.pcat, price: s.pprice, stock: s.pstock, description: s.pdesc,
      oldPrice: 0, tag: "", sizes: [], images: [], image: json.data.url, hidden: false,
      merchantId: me.id, merchantName: me.shopName, createdAt: FieldValue.serverTimestamp(),
    });
    await touchCatalog();
    await ref.delete();
    const live = Number(me.paidUntil) > Date.now();
    return say(chat, live ? "Product added." : "Product saved. It will show in the shop after your monthly plan is paid.", MENU);
  }
  const steps = {
    pname: ["pcat", "Category? (for example Saree)"], pcat: ["pprice", "Price in taka?"],
    pprice: ["pstock", "Stock quantity?"], pstock: ["pdesc", "Short description?"],
    pdesc: ["pphoto", "Send the product photo."],
  };
  let value = text.slice(0, s.step === "pdesc" ? 1000 : 100);
  if (s.step === "pprice" || s.step === "pstock") {
    value = num(text);
    if (!(value >= (s.step === "pprice" ? 1 : 0) && value <= 1e7)) return say(chat, "Enter a valid number.");
  } else if (!value || value.startsWith("/")) return say(chat, "Please type it.");
  const [next, question] = steps[s.step];
  await ref.update({ step: next, [s.step]: value });
  return say(chat, question);
}

async function handle(msg) {
  const chat = msg.chat.id;
  const uid = msg.from.id;
  const text = (msg.text || "").trim();
  const ref = db.collection("botSessions").doc(String(uid));

  if (text === "/start" || text === "/cancel") {
    await ref.delete();
    const d = (await find("telegramId", uid))[0];
    return say(chat, "Welcome to Nakshi Noor merchants!", loggedIn(d?.data()) ? MENU : GUEST);
  }

  if (text === LOGOUT) {
    await ref.delete();
    const d = (await find("telegramId", uid))[0];
    if (d) await d.ref.update({ botLoggedOut: true });
    return say(chat, "You are logged out.", GUEST);
  }

  if (Object.values(M).includes(text)) return menu(chat, uid, text, ref);

  if (text === REGISTER || text === LOGIN) {
    const mine = await find("telegramId", uid);
    if (mine.length) {
      if (text === LOGIN) await mine[0].ref.update({ botLoggedOut: false });
      return status(chat, { ...mine[0].data(), ...(text === LOGIN ? { botLoggedOut: false } : {}) });
    }
    if (text === REGISTER) {
      const portal = (await db.doc("settings/merchantPortal").get()).data() || {};
      if (portal.open === false) return say(chat, portal.message || "The merchant portal is closed now.", GUEST);
    }
    await ref.set({ step: "phone", mode: text === LOGIN ? "login" : "register" });
    return say(chat, "Tap the button to share your phone number.", {
      keyboard: [[{ text: "Share my phone number", request_contact: true }]], resize_keyboard: true,
    });
  }

  const s = (await ref.get()).data();
  if (!s) return say(chat, "Please choose from the menu.", GUEST);

  if (s.step === "edit" || /^p(name|cat|price|stock|desc|photo)$/.test(s.step)) return product(msg, s, ref, text);

  if (s.step === "phone") {
    if (!msg.contact || msg.contact.user_id !== uid) return say(chat, "Please share your own number with the button.");
    const phone = normPhone(msg.contact.phone_number);
    const found = phone ? await find("phone", phone) : [];
    if (!phone || s.mode === "login") {
      await ref.delete();
      if (found.length !== 1 || found[0].data().telegramId)
        return say(chat, "I could not link an account. Register, or contact NakshiNoor.", GUEST);
      await found[0].ref.update({ telegramId: uid });
      return status(chat, found[0].data());
    }
    if (found.length) {
      await ref.delete();
      return say(chat, `This number already has an account. Tap ${LOGIN}.`, GUEST);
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
    return say(chat, "This number already has an account.", GUEST);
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
    return say(chat, "This number already has a login. Use the portal.", GUEST);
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
  return say(chat, `Submitted. Waiting for approval.\nFor the website, open ${PORTAL}, tap Forgot password and set your password.`, GUEST);
}

export default async (req) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret) return new Response("SETUP_SECRET missing", { status: 500 });
  const url = new URL(req.url);

  // Open once in the browser to connect Telegram: ?setup=YOUR_SETUP_SECRET
  if (req.method === "GET") {
    if (url.searchParams.get("setup") !== secret) return new Response("Not found", { status: 404 });
    await tg("setWebhook", {
      url: url.origin + url.pathname, secret_token: secret, allowed_updates: ["message", "callback_query"],
    });
    return new Response("Bot connected.");
  }

  if (req.headers.get("x-telegram-bot-api-secret-token") !== secret)
    return new Response("Forbidden", { status: 403 });
  const update = await req.json();
  const q = update.callback_query;
  const msg = q ? q.message : update.message;
  if (msg?.chat.type === "private") {
    try {
      start();
      await (q ? tap(q) : handle(msg));
    } catch (e) {
      console.error(e.message);
      await say(msg.chat.id, "Something went wrong. Please try again.").catch(() => {});
    }
  }
  return new Response("ok");
};
