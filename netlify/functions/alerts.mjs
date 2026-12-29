// Every 10 minutes: tells logged-in merchants about new orders.
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

export const config = { schedule: "*/10 * * * *" };

export default async () => {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_KEY)) });
  const db = getFirestore();
  const state = db.doc("botState/alerts");
  const now = Timestamp.now();
  const last = (await state.get()).data()?.last;
  if (last) {
    const orders = await db.collection("orders").where("createdAt", ">", last).where("createdAt", "<=", now).get();
    for (const order of orders.docs) {
      const o = order.data();
      for (const id of new Set(o.merchantIds || [])) {
        const m = (await db.collection("merchants").doc(id).get()).data();
        if (!m?.telegramId || m.botLoggedOut || m.status !== "active") continue;
        const res = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: m.telegramId, text: `🔔 New order ${o.orderNo}. Tap "My orders" to see it.` }),
        });
        if (!res.ok) console.error("Alert failed", res.status);
      }
    }
  }
  await state.set({ last: now });
  return new Response("ok");
};
