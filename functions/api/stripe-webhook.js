import { sendOrderNotifications } from "../_shared/order-notifications.js";

const encoder = new TextEncoder();
const MAX_SIGNATURE_AGE_SECONDS = 300;

function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function verifyStripeSignature(payload, header, secret) {
  const parts = header.split(",").map((part) => part.trim());
  const timestampValue = parts.find((part) => part.startsWith("t="))?.slice(2);
  const timestamp = Number(timestampValue);
  const signatures = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3).toLowerCase())
    .filter((value) => /^[a-f0-9]{64}$/.test(value));

  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - timestamp) > MAX_SIGNATURE_AGE_SECONDS ||
    signatures.length === 0
  ) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${timestamp}.${payload}`)
  );
  const expected = toHex(digest);
  return signatures.some((signature) => constantTimeEqual(signature, expected));
}

export async function onRequestPost({ request, env }) {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return Response.json({ error: "Secret du webhook Stripe non configuré." }, { status: 503 });
  }
  if (!env.STRIPE_SECRET_KEY || !env.RESEND_API_KEY) {
    return Response.json({ error: "Configuration serveur manquante." }, { status: 503 });
  }

  const signature = request.headers.get("stripe-signature");
  const payload = await request.text();
  if (!signature || !(await verifyStripeSignature(payload, signature, env.STRIPE_WEBHOOK_SECRET))) {
    return Response.json({ error: "Signature Stripe invalide." }, { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return Response.json({ error: "Événement Stripe invalide." }, { status: 400 });
  }

  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
    return Response.json({ received: true });
  }

  const eventSession = event.data?.object;
  const sessionId = eventSession?.id;
  if (!sessionId || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
    return Response.json({ error: "Session Stripe invalide." }, { status: 400 });
  }

  if (eventSession.payment_status !== "paid") {
    return Response.json({ received: true, ignored: "payment_not_paid" });
  }

  try {
    const stripeResponse = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }
    );
    const session = await stripeResponse.json();
    if (!stripeResponse.ok) {
      console.error("Stripe webhook session lookup failed:", stripeResponse.status);
      return Response.json({ error: "Impossible de récupérer la session Stripe." }, { status: 502 });
    }

    if (session.payment_status !== "paid" || session.status !== "complete") {
      return Response.json({ received: true, ignored: "payment_not_complete" });
    }

    await sendOrderNotifications(session, env);
    return Response.json({ received: true });
  } catch (error) {
    console.error("Stripe webhook order notification failed:", error.message);
    return Response.json({ error: "Les e-mails de commande n’ont pas pu être envoyés." }, { status: 500 });
  }
}
