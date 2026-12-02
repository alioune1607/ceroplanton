import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendAppointmentReminder } from "@/lib/whatsapp";

interface GoogleCalendarEvent {
  id: string;
  summary?: string;
  description?: string;
  status?: string;
  start?: {
    dateTime?: string;
    date?: string;
  };
}

function extractPhone(text: string): string | null {
  const match = text.match(
    /(?:\+?\d{1,3}[\s.-]?)?(?:[6789]\d{2}[\s.-]?\d{3}[\s.-]?\d{3}|\d{9,12})/
  );
  if (!match) return null;

  const digits = match[0].replace(/\D/g, "");
  if (digits.length === 9 && /^[6789]/.test(digits)) {
    return `34${digits}`;
  }
  if (digits.length >= 10 && digits.length <= 15) {
    return digits;
  }
  return null;
}

async function refreshGoogleAccessToken(refreshToken: string): Promise<string | null> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!res.ok) return null;
  const data = await res.json();
  return data.access_token ?? null;
}

export async function GET(request: Request) {
  // Seguridad: solo permite ejecutar el cron con tu clave secreta
  const { searchParams } = new URL(request.url);
  const authHeader = request.headers.get("authorization");
  const querySecret = searchParams.get("secret");
  const expectedSecret = process.env.CRON_SECRET;

  const isAuthorized =
    expectedSecret &&
    (authHeader === `Bearer ${expectedSecret}` || querySecret === expectedSecret);

  if (!isAuthorized) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const admin = createAdminClient();
  const { data: clinics, error: clinicsError } = await admin
    .from("clinics")
    .select("*")
    .eq("is_active", true);

  if (clinicsError || !clinics) {
    return NextResponse.json({ error: "Error leyendo clínicas" }, { status: 500 });
  }

  const now = new Date();
  const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  let syncedEvents = 0;
  let remindersSent = 0;
  const errors: string[] = [];

  for (const clinic of clinics) {
    // 1. Sincronizar citas próximas de Google Calendar
    let accessToken: string | null = clinic.google_access_token;

    if (accessToken || clinic.google_refresh_token) {
      const calendarUrl = new URL(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
          clinic.google_calendar_id || "primary"
        )}/events`
      );
      calendarUrl.searchParams.set("timeMin", now.toISOString());
      calendarUrl.searchParams.set("timeMax", nextWeek.toISOString());
      calendarUrl.searchParams.set("singleEvents", "true");
      calendarUrl.searchParams.set("orderBy", "startTime");

      let googleRes = accessToken
        ? await fetch(calendarUrl.toString(), {
            headers: { Authorization: `Bearer ${accessToken}` },
          })
        : new Response(null, { status: 401 });

      if (googleRes.status === 401 && clinic.google_refresh_token) {
        const newToken = await refreshGoogleAccessToken(clinic.google_refresh_token);
        if (newToken) {
          accessToken = newToken;
          await admin
            .from("clinics")
            .update({ google_access_token: newToken })
            .eq("id", clinic.id);

          googleRes = await fetch(calendarUrl.toString(), {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
        }
      }

      if (googleRes.ok) {
        const googleData = await googleRes.json();
        const events: GoogleCalendarEvent[] = googleData.items || [];

        for (const ev of events) {
          if (ev.status === "cancelled" || !ev.start?.dateTime) continue;

          const summary = ev.summary || "Cita sin título";
          const phone = extractPhone(`${summary} ${ev.description || ""}`);

          const { data: existing } = await admin
            .from("appointments")
            .select("id, status")
            .eq("clinic_id", clinic.id)
            .eq("google_event_id", ev.id)
            .maybeSingle();

          if (existing) {
            await admin
              .from("appointments")
              .update({
                patient_name: summary,
                patient_phone: phone,
                start_time: ev.start.dateTime,
                ...(existing.status === "no_phone" && phone ? { status: "pending" } : {}),
              })
              .eq("id", existing.id);
          } else {
            await admin.from("appointments").insert({
              clinic_id: clinic.id,
              google_event_id: ev.id,
              patient_name: summary,
              patient_phone: phone,
              start_time: ev.start.dateTime,
              status: phone ? "pending" : "no_phone",
            });
          }

          syncedEvents++;
        }
      } else {
        errors.push(`Calendar error en clínica ${clinic.clinic_name}: ${googleRes.status}`);
      }
    }

    // 2. Buscar citas pendientes que empiecen dentro de las próximas X horas (por defecto 24h)
    const hoursBefore = clinic.reminder_hours_before || 24;
    const windowEnd = new Date(now.getTime() + hoursBefore * 60 * 60 * 1000);

    const { data: dueAppointments } = await admin
      .from("appointments")
      .select("*")
      .eq("clinic_id", clinic.id)
      .eq("status", "pending")
      .not("patient_phone", "is", null)
      .gt("start_time", now.toISOString())
      .lte("start_time", windowEnd.toISOString());

    for (const appt of dueAppointments || []) {
      if (!appt.patient_phone) continue;

      try {
        const messageId = await sendAppointmentReminder({
          to: appt.patient_phone,
          clinicName: clinic.clinic_name,
          appointmentId: appt.id,
          startTimeIso: appt.start_time,
        });

        await admin
          .from("appointments")
          .update({
            status: "reminded",
            whatsapp_message_id: messageId || null,
            reminded_at: new Date().toISOString(),
          })
          .eq("id", appt.id);

        remindersSent++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Error desconocido";
        errors.push(`WhatsApp error en cita ${appt.id}: ${msg}`);
      }
    }
  }

  return NextResponse.json({
    ok: true,
    executedAt: now.toISOString(),
    clinicsProcessed: clinics.length,
    syncedEvents,
    remindersSent,
    errors,
  });
}