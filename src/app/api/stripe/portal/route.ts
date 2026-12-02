import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getStripe } from "@/lib/stripe";

export async function POST() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "No autenticado" }, { status: 401 });
  }

  const { data: clinic } = await supabase
    .from("clinics")
    .select("stripe_customer_id")
    .eq("user_id", user.id)
    .single();

  if (!clinic?.stripe_customer_id) {
    return NextResponse.json({ error: "Aún no tienes suscripción en Stripe" }, { status: 400 });
  }

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
  const stripe = getStripe();

  const portalSession = await stripe.billingPortal.sessions.create({
    customer: clinic.stripe_customer_id,
    return_url: `${siteUrl}/dashboard`,
  });

  return NextResponse.json({ url: portalSession.url });
}