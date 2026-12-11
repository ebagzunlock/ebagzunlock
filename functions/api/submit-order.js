import { sendOrderNotifications } from "../_shared/order-notifications.js";

export async function onRequestPost({ request, env }) {
  try {
    if (!env.STRIPE_SECRET_KEY || !env.RESEND_API_KEY) {
      return Response.json({ error: "Configuration serveur manquante." }, { status: 500 });
    }

    const { sessionId } = await request.json();
    if (!sessionId || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
      return Response.json({ error: "Référence de paiement invalide." }, { status: 400 });
    }

    const stripeResponse = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }
    );
    const session = await stripeResponse.json();

    if (!stripeResponse.ok || session.payment_status !== "paid" || session.status !== "complete") {
      return Response.json({ error: "Paiement non confirmé. Commande non envoyée." }, { status: 403 });
    }

    const result = await sendOrderNotifications(session, env);
    return Response.json({ success: true, ...result });
  } catch (error) {
    console.error("Erreur commande :", error.message);
    return Response.json({ error: error.message || "Erreur lors de l'envoi de la commande." }, { status: 502 });
  }
}
