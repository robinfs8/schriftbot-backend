require("dotenv").config();
const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const admin = require("firebase-admin");
const crypto = require("crypto");
const { sendeMail } = require("./mail");
const {
  vertragsbestaetigung,
  kuendigungsbestaetigung,
  widerrufsbestaetigung,
} = require("./rechtstexte");

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const app = express();

// --- 1. FIREBASE INITIALISIERUNG ---
const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
  : require("./serviceAccountKey.json");

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}
const db = admin.firestore();

app.use(cors());

// VORÜBERGEHEND: Wartung (Firestore-Tageskontingent aufgebraucht). Keine
// neuen Käufe, keine Downloads. Der Stripe-Webhook bleibt offen — Stripe
// wiederholt fehlgeschlagene Zustellungen bis zu 3 Tage lang.
const WARTUNG = false;
app.use((req, res, next) => {
  if (!WARTUNG || req.method === "GET" || req.path.startsWith("/webhook")) return next();
  return res.status(503).json({ error: "Wartungsarbeiten — bitte später erneut versuchen." });
});

// CVE-2026-111497: Brotli-Decoder in Node < 24.22.1 ist per RCE angreifbar.
// Komprimierte Request-Bodies ablehnen, bevor express.json/raw sie entpacken.
app.use((req, res, next) => {
  if (/\bbr\b/i.test(req.headers["content-encoding"] || "")) {
    return res.status(415).send("Unsupported Content-Encoding");
  }
  next();
});

// Hinter dem Vercel-Proxy steht die echte Client-Adresse in X-Forwarded-For.
// Ohne das sähen alle Anfragen aus wie ein einziger Anschluss.
app.set("trust proxy", true);

// =============================================================================
// SCHUTZ VOR MISSBRAUCH: Ratenbegrenzung
// -----------------------------------------------------------------------------
// Bewusst im Speicher, nicht in Firestore: Ein Zähler in Firestore kostet
// selbst bei jeder Anfrage Lese- und Schreibvorgänge — genau das, was er
// schützen soll. Auf Vercel hat jede Instanz ihren eigenen Speicher, die
// Grenzen gelten also je Instanz. Das reicht gegen Skripte und Spam; harte
// Obergrenzen (z. B. E-Mails pro Tag) liegen zusätzlich in Firestore.
// =============================================================================
const zaehler = new Map(); // schluessel -> { start, n }
let letztesAufraeumen = 0;

function erlaubt(schluessel, max, fensterMs) {
  const jetzt = Date.now();
  if (zaehler.size > 5000 && jetzt - letztesAufraeumen > 60 * 1000) {
    letztesAufraeumen = jetzt;
    for (const [k, e] of zaehler) {
      if (jetzt - e.start > e.fenster) zaehler.delete(k);
    }
  }
  const e = zaehler.get(schluessel);
  if (!e || jetzt - e.start >= fensterMs) {
    zaehler.set(schluessel, { start: jetzt, n: 1, fenster: fensterMs });
    return true;
  }
  if (e.n >= max) return false;
  e.n += 1;
  return true;
}

// Vercel setzt x-real-ip selbst; ein vom Browser mitgeschickter Wert wird
// dort überschrieben.
function clientIp(req) {
  return String(req.headers["x-real-ip"] || req.ip || req.socket?.remoteAddress || "?")
    .split(",")[0]
    .trim();
}

function begrenzung(name, max, fensterMs) {
  return (req, res, next) => {
    if (erlaubt(`${name}:${clientIp(req)}`, max, fensterMs)) return next();
    res.set("Retry-After", String(Math.ceil(fensterMs / 1000)));
    return res
      .status(429)
      .json({ error: "Zu viele Anfragen. Bitte versuche es später noch einmal." });
  };
}

const MINUTE = 60 * 1000;
const STUNDE = 60 * MINUTE;
const TAG = 24 * STUNDE;

// Grundschutz für alles außer dem Stripe-Webhook (den schickt Stripe, und
// eine abgelehnte Zustellung würde nur wiederholt).
const grundschutz = begrenzung("alle", 300, 5 * MINUTE);
app.use((req, res, next) =>
  req.path.startsWith("/webhook") ? next() : grundschutz(req, res, next)
);

// =============================================================================
// E-MAILS AUS FORMULAREN (Kündigung, Widerruf) — begrenzt
// -----------------------------------------------------------------------------
// Ohne Grenze könnte jeder über die Formulare beliebig viele E-Mails an
// beliebige Adressen auslösen: Belästigung Dritter und das Gmail-Limit
// (ca. 500/Tag) wäre schnell erreicht — dann kämen auch Vertrags-
// bestätigungen nicht mehr an. Deshalb:
//   - je Empfängeradresse höchstens 3 am Tag (im Speicher),
//   - insgesamt höchstens 200 am Tag (metrics/mail_tag in Firestore,
//     1 Lese- + 1 Schreibvorgang je Formular-Mail).
// Vertragsbestätigungen aus dem Webhook laufen nicht hierüber.
// =============================================================================
const FORMULAR_MAILS_JE_ADRESSE = 3;
const FORMULAR_MAILS_GESAMT = 200;

async function formularMailKontingent() {
  const tag = new Date().toISOString().slice(0, 10);
  const ref = db.collection("metrics").doc("mail_tag");
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const n = snap.exists && snap.data().tag === tag ? snap.data().anzahl || 0 : 0;
      if (n >= FORMULAR_MAILS_GESAMT) return false;
      tx.set(ref, { tag, anzahl: n + 1 });
      return true;
    });
  } catch (err) {
    // Firestore nicht erreichbar: lieber die (gesetzlich geschuldete)
    // Bestätigung schicken. Die Grenze je Adresse und je IP greift weiter.
    console.error("⚠️ Mail-Kontingent nicht prüfbar:", err.message);
    return true;
  }
}

async function sendeFormularMail(mail) {
  const an = String(mail.an || "").trim().toLowerCase();
  if (!an) return { ok: false, fehler: "keine-empfaengeradresse" };
  if (!erlaubt(`mail:${an}`, FORMULAR_MAILS_JE_ADRESSE, TAG)) {
    console.warn("✋ Mail-Grenze je Adresse erreicht");
    return { ok: false, fehler: "limit-adresse" };
  }
  if (!(await formularMailKontingent())) {
    console.warn("✋ Tagesgrenze für Formular-Mails erreicht");
    return { ok: false, fehler: "limit-tag" };
  }
  return sendeMail(mail);
}

app.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const sig = req.headers["stripe-signature"];
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error(`❌ Webhook Signatur Fehler: ${err.message}`);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    console.log("✅ Webhook empfangen:", event.type);

    // =============================================================================
    // ERSTKAUF: checkout.session.completed (Tag 1)
    // =============================================================================
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const uid = session.client_reference_id;

      if (!uid) {
        console.error("❌ Keine UID in Checkout Session gefunden");
        return res.json({ received: true });
      }

      try {
        const sessionWithItems = await stripe.checkout.sessions.retrieve(
          session.id,
          { expand: ["line_items.data.price.product"] }
        );

        const product = sessionWithItems.line_items.data[0].price.product;
        const creditsToAdd = downloadsFuer(
          sessionWithItems.line_items.data[0].price.id,
          product
        );
        const isUnlimited = product.metadata.isUnlimited === "true";
        const hasPREMIUM = product.metadata.hasPREMIUM === "true";
        const planName = product.metadata.planName || product.name;

        console.log(
          `🌟 ERSTKAUF: User ${uid} → ${creditsToAdd} Credits (${planName})`
        );

        await updateFirestoreUser(uid, {
          creditsToAdd,
          isUnlimited,
          hasPREMIUM,
          planName,
          subscriptionId: session.subscription,
          customerId: session.customer,
          invoiceId: session.invoice || `checkout_${session.id}`,
          isRenewal: false,
        });
        await db.collection("users").doc(uid).set(
          { planPriceId: sessionWithItems.line_items.data[0].price.id },
          { merge: true }
        );

        // Wechsel (z. B. Starter → Unlimited): altes Abo sofort beenden,
        // anteilig abgerechnet — die ungenutzte Zeit wird Guthaben beim
        // Kunden und mit den nächsten Rechnungen verrechnet. Erst NACH
        // updateFirestoreUser, damit subscription.deleted das alte Abo als
        // „nicht mehr aktuell“ erkennt und den Zugang nicht entzieht.
        const altesAbo = session.metadata?.ersetzt_abo;
        if (altesAbo && altesAbo !== session.subscription) {
          try {
            await stripe.subscriptions.cancel(altesAbo, {
              prorate: true,
              invoice_now: true,
            });
            console.log(`🔁 Altes Abo ${altesAbo} ersetzt durch ${session.subscription}`);
          } catch (e) {
            console.error(`❌ Altes Abo ${altesAbo} konnte nicht beendet werden:`, e);
          }
        }

        // Testphase verbuchen: erst hier, nicht schon beim Öffnen des
        // Checkouts — ein abgebrochener Checkout soll den Test nicht kosten.
        if (session.metadata?.testphase === "ja") {
          const startedAt = new Date().toISOString();
          await Promise.all([
            db.collection("trialGrants").doc(accountKey(uid)).set({
              startedAt,
              subscriptionId: session.subscription || null,
            }),
            db.collection("users").doc(uid).set(
              { trialStartedAt: startedAt },
              { merge: true }
            ),
          ]);
          console.log(`🧪 Testphase gestartet für User ${uid}`);
        }

        const ab = abAusMetadata(session.metadata);
        if (ab) {
          const priceId = sessionWithItems.line_items.data[0].price.id;
          const tarif = WOCHE_PRICE_IDS.includes(priceId) ? "woche" : "monat";
          await zaehleAb(ab, {
            abgeschlossen: 1,
            [session.metadata?.testphase === "ja" ? `testphasen_${tarif}` : `kaeufe_${tarif}`]: 1,
          });
          await db.collection("users").doc(uid).set(
            { abTest: ab.test, abVariante: ab.variante },
            { merge: true }
          );
        }

        if (session.mode === "subscription") {
          await sendeVertragsbestaetigung(session, sessionWithItems, uid);
        }
      } catch (err) {
        console.error("❌ Fehler bei Erstkauf:", err);
        console.error("Stack:", err.stack);
      }
    }

    // =============================================================================
    // MONATLICHE VERLÄNGERUNG: invoice.paid
    // =============================================================================
    if (event.type === "invoice.paid") {
      const invoice = event.data.object;

      try {
        await zaehleAbRechnung(invoice);
      } catch (err) {
        console.error("⚠️ A/B-Zählung fehlgeschlagen:", err);
      }

      if (invoice.billing_reason === "subscription_create")
        return res.json({ received: true });

      if (invoice.billing_reason === "subscription_cycle") {
        console.log(`🔄 Verlängerung erkannt für Invoice: ${invoice.id}`);

        try {
          // Subscription-ID aus neuer API-Struktur holen
          const subscriptionId =
            invoice.parent?.subscription_details?.subscription ||
            invoice.subscription ||
            null;

          // 1. VERSUCH: UID direkt aus invoice.parent.subscription_details.metadata
          let uid = invoice.parent?.subscription_details?.metadata?.uid || null;
          console.log(`🔍 UID aus Invoice-Metadata: ${uid}`);

          // 2. VERSUCH: UID aus Subscription-Metadaten via Stripe API
          if (!uid && subscriptionId) {
            const subscription = await stripe.subscriptions.retrieve(
              subscriptionId
            );
            uid = subscription.metadata.uid;
            console.log(`🔍 UID aus Subscription-Metadata: ${uid}`);
          }

          // 3. VERSUCH: Suche in Firestore nach stripeCustomerId
          if (!uid) {
            console.log(`🔍 Suche User mit Customer-ID: ${invoice.customer}`);
            const userSnapshot = await db
              .collection("users")
              .where("stripeCustomerId", "==", invoice.customer)
              .limit(1)
              .get();

            if (!userSnapshot.empty) {
              uid = userSnapshot.docs[0].id;
              console.log(`✅ User-UID über Customer-ID gefunden: ${uid}`);
            }
          }

          if (!uid) {
            console.error(
              `❌ Kritisch: Kein User für Customer ${invoice.customer} gefunden.`
            );
            return res.json({ received: true });
          }

          // Produkt-ID aus neuer API-Struktur holen
          const lineItem = invoice.lines.data[0];
          const productId =
            lineItem?.pricing?.price_details?.product ||
            lineItem?.price?.product ||
            lineItem?.plan?.product;

          if (!productId) {
            console.error(
              "❌ Kein Product gefunden. Line item:",
              JSON.stringify(lineItem)
            );
            return res.json({ received: true });
          }

          const product = await stripe.products.retrieve(productId);
          const rechnungsPreis =
            lineItem?.pricing?.price_details?.price ||
            lineItem?.price?.id ||
            lineItem?.plan?.id;
          const creditsToAdd = downloadsFuer(rechnungsPreis, product);
          const isUnlimited = product.metadata.isUnlimited === "true";
          const planName = product.metadata.planName || product.name;

          await updateFirestoreUser(uid, {
            creditsToAdd,
            isUnlimited,
            planName,
            subscriptionId, // ← nicht mehr invoice.subscription
            customerId: invoice.customer,
            invoiceId: invoice.id,
            isRenewal: true,
          });
        } catch (err) {
          console.error("❌ Fehler im invoice.paid Flow:", err);
        }
      }
    }

    // =============================================================================
    // ABO GEKÜNDIGT
    // =============================================================================
    if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object;
      const uid = subscription.metadata.uid;
      // Ein ersetztes Abo (Wechsel Starter → Unlimited) betrifft das Konto
      // nicht mehr: Das Konto hängt schon am neuen Abo.
      if (uid) {
        const aktuell = (await db.collection("users").doc(uid).get()).data()?.subscriptionId;
        if (aktuell && aktuell !== subscription.id) {
          console.log(`↪️ ${event.type} für ersetztes Abo ${subscription.id} ignoriert`);
          return res.json({ received: true });
        }
      }

      console.log(`🚫 ABO GEKÜNDIGT für User: ${uid}`);

      if (uid) {
        try {
          await db.collection("users").doc(uid).set(
            {
              credits: 0,
              isUnlimited: false,
              plan: "expired",
              lastPaymentStatus: "canceled",
              subscriptionEndDate: new Date().toISOString(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          console.log(
            `✅ User ${uid}: Zugriff entzogen, Credits auf 0 gesetzt`
          );
        } catch (err) {
          console.error("❌ Firestore Error (subscription.deleted):", err);
        }
      }
    }

    // =============================================================================
    // ABO AKTUALISIERT (z. B. Kündigung zum Laufzeitende gesetzt)
    // Hält den Firestore-Status synchron, damit die UI "Gekündigt – Zugang bis
    // TT.MM.JJJJ" korrekt anzeigen kann (§ 312k Nachvollziehbarkeit).
    // =============================================================================
    if (event.type === "customer.subscription.updated") {
      const subscription = event.data.object;
      const uid = subscription.metadata?.uid;
      // Ein ersetztes Abo (Wechsel Starter → Unlimited) betrifft das Konto
      // nicht mehr: Das Konto hängt schon am neuen Abo.
      if (uid) {
        const aktuell = (await db.collection("users").doc(uid).get()).data()?.subscriptionId;
        if (aktuell && aktuell !== subscription.id) {
          console.log(`↪️ ${event.type} für ersetztes Abo ${subscription.id} ignoriert`);
          return res.json({ received: true });
        }
      }

      if (uid) {
        try {
          // Seit API-Version 2025 am Abo-Posten, vorher am Abo selbst.
          const periodEnd =
            subscription.items?.data?.[0]?.current_period_end ??
            subscription.current_period_end;
          const update = {
            cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
            subscriptionStatus: subscription.status,
            currentPeriodEnd: periodEnd
              ? new Date(periodEnd * 1000).toISOString()
              : null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };

          // Bezahlschranke: Scheitert die Zahlung, bleibt das Abo bei Stripe
          // je nach Einstellung wochenlang past_due/unpaid — und isUnlimited
          // stünde so lange weiter auf true. Nach einer Testphase heißt das:
          // Unlimited gratis, solange Stripe noch Versuche macht.
          // Deshalb Zugang sofort entziehen, wenn
          //   - das Abo unpaid / incomplete_expired ist, oder
          //   - es past_due ist und noch NIE eine bezahlte Rechnung > 0 €
          //     hatte (= erste Zahlung nach der Testphase ist geplatzt).
          // Zahlt der Kunde doch noch, stellt invoice.paid (subscription_cycle)
          // den Zugang über updateFirestoreUser wieder her.
          if (await sollZugangEntziehen(subscription)) {
            Object.assign(update, {
              credits: 0,
              isUnlimited: false,
              plan: "expired",
              lastPaymentStatus: subscription.status,
            });
            console.log(
              `⛔ Zahlung offen (${subscription.status}) — Zugang für ${uid} entzogen`
            );
          }

          await db.collection("users").doc(uid).set(update, { merge: true });
          console.log(
            `🔁 Abo-Status aktualisiert für ${uid}: cancel_at_period_end=${subscription.cancel_at_period_end}`
          );
        } catch (err) {
          console.error("❌ Firestore Error (subscription.updated):", err);
        }
      }
    }

    // =============================================================================
    // ZAHLUNG FEHLGESCHLAGEN
    // =============================================================================
    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object;

      try {
        // Seit API-Version 2025 steht die Abo-ID unter invoice.parent —
        // invoice.subscription gibt es dort nicht mehr. Ohne den Fallback
        // kehrte dieser Zweig immer sofort zurück.
        const subId =
          invoice.parent?.subscription_details?.subscription ||
          invoice.subscription ||
          null;
        if (!subId) return res.json({ received: true });

        const subscription = await stripe.subscriptions.retrieve(subId);
        const uid = subscription.metadata.uid;

        console.log(`⚠️ ZAHLUNG FEHLGESCHLAGEN für User: ${uid}`);

        if (uid) {
          await db.collection("users").doc(uid).set(
            {
              lastPaymentStatus: "past_due",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          console.log(`⚠️ User ${uid}: Status auf "past_due" gesetzt`);
        }
      } catch (err) {
        console.error("❌ Fehler bei payment_failed:", err);
      }
    }

    res.json({ received: true });
  }
);

// Siehe customer.subscription.updated: Wann eine offene Zahlung den Zugang
// sofort kostet. Fragt nur Stripe, kein Firestore-Lesevorgang.
async function sollZugangEntziehen(subscription) {
  const status = subscription.status;
  if (status === "unpaid" || status === "incomplete_expired") return true;
  if (status !== "past_due") return false;
  try {
    const bezahlt = await stripe.invoices.list({
      subscription: subscription.id,
      status: "paid",
      limit: 10,
    });
    return !bezahlt.data.some((inv) => inv.amount_paid > 0);
  } catch (err) {
    console.error("⚠️ Rechnungen nicht abrufbar, Zugang bleibt:", err);
    return false;
  }
}

// =============================================================================
// HILFSFUNKTION: Firestore Update mit Idempotenz & Credit-Addition
// =============================================================================
async function updateFirestoreUser(uid, data) {
  const userRef = db.collection("users").doc(uid);

  // Idempotenz-Check: Wurde diese Rechnung schon verarbeitet?
  const doc = await userRef.get();
  if (
    doc.exists &&
    data.invoiceId &&
    doc.data().payments?.some((p) => p.invoiceId === data.invoiceId)
  ) {
    console.log(`⚠️ Invoice ${data.invoiceId} bereits verarbeitet - ABBRUCH`);
    return;
  }

  const currentData = doc.exists ? doc.data() : {};
  const currentCredits = currentData.credits || 0;

  // Unlimited: immer 999999.
  // Limitierter Tarif (Starter): bei jeder Verlängerung auf das Kontingent
  // des neuen Zeitraums ZURÜCKSETZEN — ungenutzte Downloads verfallen (AGB).
  // Beim Erstkauf addieren, damit übrige Gratis-Downloads erhalten bleiben.
  const newCredits = data.isUnlimited
    ? 999999
    : data.isRenewal
    ? data.creditsToAdd
    : currentCredits + data.creditsToAdd;

  console.log(
    `📊 Credits: ${currentCredits} → ${newCredits} (${data.isRenewal ? "Verlängerung" : "Erstkauf"})`
  );

  const updateData = {
    credits: newCredits,
    isUnlimited: data.isUnlimited,
    hasPREMIUM: true,
    lastPaymentStatus: "active",
    stripeCustomerId: data.customerId,
    lastRenewalDate: new Date().toISOString(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    payments: admin.firestore.FieldValue.arrayUnion({
      invoiceId: data.invoiceId,
      credits: data.creditsToAdd,
      isRenewal: data.isRenewal,
      date: new Date().toISOString(),
      status: "completed",
    }),
  };

  // Plan & SubscriptionId nur bei Abos setzen, nicht bei Einmalkäufen
  if (data.subscriptionId) {
    updateData.plan = data.planName;
    updateData.subscriptionId = data.subscriptionId;
  } else if (data.planName === "400") {
    updateData.plan = data.planName;
  }

  await userRef.set(updateData, { merge: true });

  console.log(
    `✅ Firestore aktualisiert: User ${uid} hat jetzt ${newCredits} Credits`
  );
}

// =============================================================================
// JSON MIDDLEWARE
// =============================================================================
app.use(express.json());

// =============================================================================
// GRATIS-DOWNLOADS FÜR NEUE KONTEN
// -----------------------------------------------------------------------------
// Die Gutschrift lag vorher im Browser-Code: Wer ein Konto anlegte, schrieb
// sich selbst credits: 10 ins eigene Dokument. Ein Inkognito-Fenster oder ein
// frisch installierter Browser hat zwar KEIN Guthaben zurückgesetzt — das
// steht serverseitig am Konto — wohl aber die Google-Anmeldung. Mit dem
// nächsten Google-Konto lief dieselbe Gutschrift erneut, beliebig oft.
//
// Deshalb entscheidet ab hier ausschließlich der Server: downloadGrants/
// {hash(uid)} — pro Konto genau eine Gutschrift, für immer. Der Eintrag
// überlebt auch das Löschen des Kontos, sonst wäre "Konto löschen → neu
// anmelden" der nächste Trick. Gehasht abgelegt (Art. 5 Abs. 1 lit. c DSGVO).
//
// Eine Grenze pro Internetanschluss (IP) gab es bis 06.12.2026. Sie ist
// bewusst entfernt: Schulen, Klassenzimmer und WGs teilen sich eine IP —
// dort hätte das 4. neue Konto am Tag keine Gratis-Downloads bekommen.
// =============================================================================
const FREE_DOWNLOADS = 5;

function accountKey(uid) {
  return crypto.createHash("sha256").update(`schriftbot:uid:${uid}`).digest("hex");
}

app.post("/claim-free-downloads", begrenzung("gratis", 20, STUNDE), async (req, res) => {
  const uid = await uidFromOptionalToken(req);
  if (!uid) return res.status(401).json({ error: "Nicht autorisiert" });

  const userRef = db.collection("users").doc(uid);
  const accountRef = db.collection("downloadGrants").doc(accountKey(uid));

  try {
    const result = await db.runTransaction(async (tx) => {
      const [userSnap, accountSnap] = await tx.getAll(userRef, accountRef);

      const userData = userSnap.exists ? userSnap.data() : null;
      const credits = userData?.credits || 0;

      // 1. Dieses Konto hatte seine Gutschrift schon.
      if (accountSnap.exists) {
        return { granted: 0, credits, reason: "already-claimed" };
      }

      // 2. Nur ein frisch angelegtes Konto fragt überhaupt. Das Flag setzt der
      //    Client beim Anlegen; es allein schaltet nichts frei — ohne Sperre 1
      //    wäre es sonst wieder selbst ausstellbar.
      if (!userData || userData.freeDownloadsPending !== true) {
        return { granted: 0, credits, reason: "not-eligible" };
      }

      tx.set(accountRef, {
        grantedAt: admin.firestore.FieldValue.serverTimestamp(),
        amount: FREE_DOWNLOADS,
      });
      tx.set(
        userRef,
        {
          credits: admin.firestore.FieldValue.increment(FREE_DOWNLOADS),
          freeDownloadsGranted: FREE_DOWNLOADS,
          freeDownloadsGrantedAt: admin.firestore.FieldValue.serverTimestamp(),
          freeDownloadsPending: false,
        },
        { merge: true }
      );

      return {
        granted: FREE_DOWNLOADS,
        credits: credits + FREE_DOWNLOADS,
        reason: "granted",
      };
    });

    console.log(
      `🎁 Gratis-Downloads für ${uid}: ${result.reason} (${result.granted})`
    );
    res.json(result);
  } catch (err) {
    console.error("❌ Fehler bei /claim-free-downloads:", err);
    res.status(500).json({ error: "Gutschrift fehlgeschlagen" });
  }
});

// =============================================================================
// DOWNLOAD ABBUCHEN / ZURÜCKBUCHEN
// -----------------------------------------------------------------------------
// Lief vorher als Transaktion im Browser. Das Abbuchen ginge dort weiterhin —
// die Firestore-Regeln lassen credits nur sinken —, das Zurückbuchen nicht:
// Ein Client, der credits erhöhen darf, kann sich beliebig viele schreiben.
// Der Server bucht deshalb beides und merkt sich jede Abbuchung in
// users/{uid}.openDebits ({debitId: Zeitpunkt}). Zurückgebucht wird nur eine
// Abbuchung, die dort steht, genau einmal und nur kurz danach.
// =============================================================================
const REFUND_WINDOW_MS = 15 * 60 * 1000;
const RUECKBUCHUNGEN_JE_TAG = 3;
const RUECKBUCHUNG_FENSTER_MS = 24 * 60 * 60 * 1000;

app.post("/spend-download-credit", begrenzung("abbuchen", 300, STUNDE), async (req, res) => {
  const uid = await uidFromOptionalToken(req);
  if (!uid) return res.status(401).json({ error: "Nicht autorisiert" });

  const userRef = db.collection("users").doc(uid);

  try {
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) {
        return { ok: false, spent: false, credits: 0, reason: "no-account" };
      }

      const data = snap.data();
      const credits = data.credits || 0;

      // Unlimited zahlt nicht mit Credits — nichts abbuchen, aber freigeben.
      if (data.isUnlimited) {
        return { ok: true, spent: false, credits };
      }
      if (credits <= 0) {
        return { ok: false, spent: false, credits: 0, reason: "empty" };
      }

      // Alte Einträge fallen beim nächsten Abbuchen heraus, die Liste wächst
      // also nicht mit jedem Download.
      const now = Date.now();
      const openDebits = {};
      for (const [id, at] of Object.entries(data.openDebits || {})) {
        if (now - at < REFUND_WINDOW_MS) openDebits[id] = at;
      }
      const debitId = crypto.randomBytes(8).toString("hex");
      openDebits[debitId] = now;

      tx.update(userRef, { credits: credits - 1, openDebits });
      return { ok: true, spent: true, credits: credits - 1, debitId };
    });
    res.json(result);
  } catch (err) {
    console.error("❌ Fehler bei /spend-download-credit:", err);
    res.status(500).json({ ok: false, spent: false, credits: 0, reason: "error" });
  }
});

app.post("/refund-download-credit", begrenzung("zurueck", 30, STUNDE), async (req, res) => {
  const uid = await uidFromOptionalToken(req);
  if (!uid) return res.status(401).json({ error: "Nicht autorisiert" });

  const debitId = String(req.body?.debitId || "");
  if (!/^[0-9a-f]{16}$/.test(debitId)) {
    return res.status(400).json({ error: "Ungültige Abbuchung" });
  }

  const userRef = db.collection("users").doc(uid);

  try {
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) return { refunded: false, reason: "no-account" };

      const data = snap.data();
      const at = data.openDebits?.[debitId];
      if (!at || Date.now() - at >= REFUND_WINDOW_MS) {
        return { refunded: false, reason: "unknown-debit" };
      }

      // Ob ein Download „fehlgeschlagen“ ist, meldet der Browser. Ohne
      // Obergrenze ließe sich nach jedem erfolgreichen Download zurückbuchen
      // — ein Credit für beliebig viele Dateien. Echte Fehlschläge sind
      // selten; 3 am Tag reichen dafür.
      const jetzt = Date.now();
      const rueckbuchungen = (data.rueckbuchungen || []).filter(
        (t) => jetzt - t < RUECKBUCHUNG_FENSTER_MS
      );
      if (!data.isUnlimited && rueckbuchungen.length >= RUECKBUCHUNGEN_JE_TAG) {
        tx.update(userRef, {
          [`openDebits.${debitId}`]: admin.firestore.FieldValue.delete(),
        });
        return { refunded: false, reason: "limit" };
      }

      const update = {
        [`openDebits.${debitId}`]: admin.firestore.FieldValue.delete(),
        rueckbuchungen: [...rueckbuchungen, jetzt],
      };
      if (!data.isUnlimited) {
        update.credits = admin.firestore.FieldValue.increment(1);
      }
      tx.update(userRef, update);
      return { refunded: true };
    });
    res.json(result);
  } catch (err) {
    console.error("❌ Fehler bei /refund-download-credit:", err);
    res.status(500).json({ refunded: false, reason: "error" });
  }
});

// Spiele-Münzen (/award-coins, /redeem-coins) sind mit den Minispielen
// entfernt. Ohne die Spiele waren sie nur noch ein Weg zu Gratis-Downloads.

// =============================================================================
// A/B-TEST DER BEZAHLSCHRANKE (Frontend: src/abTest.js)
// -----------------------------------------------------------------------------
// Die Variante reist als Metadata durch Stripe (Session + Abo). Hier wird
// gezählt, was nur der Server sicher weiß: abgeschlossene Checkouts,
// gestartete Testphasen, Käufe und echter Umsatz (jede bezahlte Rechnung,
// auch die erste nach der Testphase und alle Verlängerungen).
// metrics/ab_tests → { <test>: { <A|B>: { feld: zahl } } }
// =============================================================================
// Wochenpreise (Variante B): Starter 1,99 € mit 10 Downloads pro Woche
// (Produkt-Metadata credits=10), Unlimited 2,99 € (isUnlimited=true).
const WOCHE_PRICE_IDS = [
  process.env.STRIPE_PRICE_WOCHE_STARTER || "price_1Ujffo49gql0qC52qsLKa4Bx", // Starter 1,99/Woche
  process.env.STRIPE_PRICE_WOCHE_UNLIMITED || "price_1UjffJ49gql0qC52YECHLOCx", // Unlimited 2,99/Woche
].filter(Boolean);
// Downloads pro Zeitraum: Der Wochen-Starter bekommt fest 10 — unabhängig
// von der Produkt-Metadata in Stripe (dort stand 30; teilen sich Wochen-
// und Monatspreis ein Produkt, kann eine Zahl nicht für beide stimmen).
// Alle anderen Tarife wie bisher aus product.metadata.credits.
const DOWNLOADS_JE_PREIS = {
  [process.env.STRIPE_PRICE_WOCHE_STARTER || "price_1Ujffo49gql0qC52qsLKa4Bx"]: 10,
};
function downloadsFuer(priceId, product) {
  if (priceId && DOWNLOADS_JE_PREIS[priceId] != null) {
    return DOWNLOADS_JE_PREIS[priceId];
  }
  return parseInt(product?.metadata?.credits || "0");
}
const WOCHE_UNLIMITED_PRICE = process.env.STRIPE_PRICE_WOCHE_UNLIMITED || "price_1UjffJ49gql0qC52YECHLOCx";

function abAusMetadata(meta) {
  const test = meta?.ab_test;
  const variante = meta?.ab_variante;
  if (!test || !/^[a-z0-9_]{1,30}$/i.test(test) || !/^[AB]$/.test(variante || "")) {
    return null;
  }
  return { test, variante };
}

async function zaehleAb(ab, felder) {
  if (!ab) return;
  const inc = {};
  for (const [feld, wert] of Object.entries(felder)) {
    inc[feld] = admin.firestore.FieldValue.increment(wert);
  }
  await db
    .collection("metrics")
    .doc("ab_tests")
    .set({ [ab.test]: { [ab.variante]: inc } }, { merge: true });
}

// Jede Rechnung nur einmal zählen, auch wenn Stripe den Webhook wiederholt.
async function zaehleAbRechnung(invoice) {
  const ab = abAusMetadata(invoice.parent?.subscription_details?.metadata);
  if (!ab || !(invoice.amount_paid > 0)) return;
  try {
    await db
      .collection("abZahlungen")
      .doc(invoice.id)
      .create({ ...ab, cent: invoice.amount_paid, at: new Date().toISOString() });
  } catch {
    return; // schon gezählt
  }
  await zaehleAb(ab, { zahlungen: 1, umsatzCent: invoice.amount_paid });
}

// =============================================================================
// CHECKOUT SESSION ERSTELLEN
// =============================================================================
// Testphase „eigene Handschrift 7 Tage kostenlos": läuft über den normalen
// Unlimited-Preis, die Gratis-Tage setzt erst der Checkout.
const TRIAL_DAYS = 7;
// Wochentarif: 3 Tage (so steht es im Angebot und in der Bestellübersicht).
const trialTageFuer = (priceId) =>
  priceId && priceId === WOCHE_UNLIMITED_PRICE ? 3 : TRIAL_DAYS;
const TRIAL_PRICE_IDS = [
  "price_1UCIXb49gql0qC52MBbmP1fx", // Unlimited Abo 3,99 (eigene Handschrift)
  ...(WOCHE_UNLIMITED_PRICE ? [WOCHE_UNLIMITED_PRICE] : []), // Unlimited Woche 2,99 (A/B-Test B)
];

app.post("/create-checkout-session", begrenzung("checkout", 20, STUNDE), async (req, res) => {
  try {
    console.log("📥 Checkout Request:", req.body?.priceId, req.body?.trial === true ? "(Testphase)" : "");
    const { uid, email, priceId, widerrufsverzicht, consent, trial } = req.body;
    const ab = abAusMetadata({
      ab_test: req.body?.ab?.test,
      ab_variante: req.body?.ab?.variante,
    });

    // Ist ein Token dabei (neuere Seitenstände), muss die uid dazu passen.
    // Ältere, noch offene Tabs schicken keins — die laufen vorerst weiter.
    if (req.headers.authorization) {
      const tokenUid = await uidFromOptionalToken(req);
      if (!tokenUid || tokenUid !== uid) {
        return res.status(401).json({ error: "Nicht autorisiert" });
      }
    }

    // 1. Validierung
    if (!priceId || !uid || !email) {
      console.error("❌ Fehlende Daten:", { priceId, uid, email });
      return res.status(400).json({ error: "Fehlende Daten für den Checkout" });
    }

    // Testphase: nur für die freigegebenen Preise und nur einmal pro Konto.
    // Ob ein Konto schon getestet hat, steht in trialGrants — gehasht wie
    // downloadGrants und aus demselben Grund: Der Eintrag überlebt das
    // Löschen des Kontos.
    if (trial === true) {
      if (!TRIAL_PRICE_IDS.includes(priceId)) {
        return res.status(400).json({ error: "Für diesen Tarif gibt es keine Testphase" });
      }
      const [grantSnap, userSnap] = await Promise.all([
        db.collection("trialGrants").doc(accountKey(uid)).get(),
        db.collection("users").doc(uid).get(),
      ]);
      if (grantSnap.exists || userSnap.data()?.isUnlimited === true) {
        return res.status(409).json({ error: "trial_used" });
      }
    }

    // Kein Widerrufsverzicht mehr: Kunden behalten das gesetzliche
    // Widerrufsrecht von 14 Tagen. Die Bestellübersicht zeigt AGB,
    // Datenschutz und Widerrufsbelehrung als Hinweis; `terms` bestätigt nur,
    // dass dieser Hinweis vor der Bestellung zu sehen war.
    if (consent?.terms !== true) {
      return res.status(400).json({ error: "AGB-Hinweis fehlt" });
    }
    // Ältere Seitenstände schicken noch einen Verzicht mit — dann wird er
    // auch so protokolliert, sonst nicht.
    const waiverGiven = widerrufsverzicht === true && consent?.waiver === true;

    // Nachweis dauerhaft sichern: Wortlaut, Version und Zeitpunkt. Stripe
    // bekommt nur die kurzen Felder (Metadata ist auf 500 Zeichen je Wert
    // begrenzt), der volle Wortlaut liegt in Firestore.
    const consentRecordedAt = new Date().toISOString();
    try {
      await db.collection("consents").add({
        uid,
        email,
        priceId,
        type: "checkout",
        version: consent?.version || null,
        acceptedTerms: true,
        acceptedWaiver: waiverGiven,
        textTerms: consent?.textTerms || null,
        textWaiver: consent?.textWaiver || null,
        clientAt: consent?.at || null,
        serverAt: consentRecordedAt,
        ip:
          req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
          req.socket?.remoteAddress ||
          null,
        userAgent: req.headers["user-agent"] || null,
      });
    } catch (e) {
      // Der Nachweis darf den Kauf nicht blockieren, muss aber auffallen.
      console.error("⚠️ Consent konnte nicht protokolliert werden:", e);
    }

    // 2. Bestimmen, ob es ein Abo oder eine Einmalzahlung ist
    // Wir listen hier die IDs der Abos auf. Alles andere wird als "payment" (Einmal) behandelt.
    // index.js (in der Route /create-checkout-session)
    const subscriptionPriceIds = [
      "price_1SoLNO49gql0qC52Y0vVUK5W", // Basic Abo
      "price_1SqFid49gql0qC52OCgqnpsf", // Pass Abo
      "price_1SnmIw49gql0qC520ajSTJ5d", // Unlimited Abo
      "price_1TC4In49gql0qC52FFnrr831", // NEU: Freischalten / Beitreten Abo
      "price_1TNxWU49gql0qC52RENX2UFp", // Unlimited Abo Nr. 2
      "price_1TWfSw49gql0qC52RvoMi6b0", // Schriftbot Pass ABo (6,49) - ANker auf Schriftbot Unlimited
      "price_1TC3qW49gql0qC52CHtSeLWb", // Schriftbot Starter 2,99/moant
      "price_1UCIXb49gql0qC52MBbmP1fx", // NEU: Unlimited Abo 3,99 (eigene Handschrift)
      ...WOCHE_PRICE_IDS, // Starter 1,99 / Unlimited 2,99 pro Woche
    ];

    const isSubscription = subscriptionPriceIds.includes(priceId);
    const mode = isSubscription ? "subscription" : "payment";

    // Wechsel statt Doppel-Abo: Hat das Konto schon ein laufendes Abo (z. B.
    // Starter) und bestellt ein neues (z. B. Unlimited), beendet der Webhook
    // das alte nach dem Kauf — anteilig, die ungenutzte Zeit wird als
    // Guthaben mit den nächsten Rechnungen verrechnet. Dafür muss der Kauf
    // beim selben Stripe-Kunden landen.
    let kundeId = null;
    let ersetztAbo = null;
    try {
      const nutzer = (await db.collection("users").doc(uid).get()).data() || {};
      if (nutzer.stripeCustomerId) {
        const kunde = await stripe.customers.retrieve(nutzer.stripeCustomerId);
        if (kunde && !kunde.deleted) kundeId = kunde.id;
      }
      if (isSubscription && kundeId) {
        const laufend = await stripe.subscriptions.list({
          customer: kundeId,
          status: "all",
          limit: 20,
        });
        const alt = laufend.data.find(
          (sub) =>
            ["active", "trialing", "past_due"].includes(sub.status) &&
            !sub.items.data.some((it) => it.price.id === priceId)
        );
        const gleich = laufend.data.find(
          (sub) =>
            ["active", "trialing", "past_due"].includes(sub.status) &&
            sub.items.data.some((it) => it.price.id === priceId)
        );
        if (gleich) {
          return res.status(409).json({ error: "already_subscribed" });
        }
        if (alt) ersetztAbo = alt.id;
      }
    } catch (e) {
      console.error("⚠️ Bestehendes Abo konnte nicht geprüft werden:", e);
    }

    // 3. Session Konfiguration
    const sessionOptions = {
      line_items: [{ price: priceId, quantity: 1 }],
      mode: mode,
      ...(kundeId ? { customer: kundeId } : { customer_email: email }),
      client_reference_id: uid, // Wichtig für den Webhook (Identifikation)
      success_url: `https://schriftbot.com/success`,
      cancel_url: `https://schriftbot.com/`,
      // Metadata auf Session-Ebene (für beide Modi), als Nachweis mit
      // Zeitstempel in Stripe.
      metadata: {
        uid,
        widerrufsverzicht: waiverGiven ? "ja" : "nein",
        hinweis_datum: consentRecordedAt,
        agb_zugestimmt: "ja",
        einwilligung_version: String(consent?.version || "unversioniert"),
        ...(trial === true && { testphase: "ja" }),
        ...(ab && { ab_test: ab.test, ab_variante: ab.variante }),
        ...(ersetztAbo && { ersetzt_abo: ersetztAbo }),
      },
    };

    // 4. Spezifische Daten je nach Modus hinzufügen
    if (isSubscription) {
      sessionOptions.subscription_data = {
        metadata: {
          uid, // Wichtig für Subscriptions
          // Damit jede spätere Rechnung ihrer Testvariante zugeordnet wird.
          ...(ab && { ab_test: ab.test, ab_variante: ab.variante }),
        },
      };
      // Stripe fragt die Zahlungsart trotzdem ab und bucht erst nach Ablauf
      // der Testphase ab. Wer vorher kündigt, zahlt nichts.
      if (trial === true) {
        sessionOptions.subscription_data.trial_period_days = trialTageFuer(priceId);
        // Ab 29.10.2026 bestellt: Kündigung in der Testphase beendet sie
        // sofort (so steht es in der Bestellübersicht und den AGB). Ältere
        // Testphasen ohne diese Marke laufen wie zugesagt bis zum Ende.
        sessionOptions.subscription_data.metadata.testphase_kuendigung = "sofort";
      }
    } else {
      sessionOptions.payment_intent_data = {
        metadata: { uid }, // Wichtig für Einmalzahlungen
      };
    }

    // Pflichtangaben nach § 312j Abs. 2 BGB direkt über „Kostenpflichtig
    // abonnieren“ (Laufzeit, Verlängerung, Kündigung). Preis und Testphase
    // zeigt Stripe selbst darüber an. Die frühere Bestellübersicht auf
    // schriftbot.com entfällt.
    if (isSubscription) {
      const woche = WOCHE_PRICE_IDS.includes(priceId);
      // Kurz halten: nur Testphase, Laufzeit/Verlängerung, Kündigung, AGB.
      const teile = [];
      if (trial === true) {
        teile.push(
          `${trialTageFuer(priceId)} Tage kostenlos, in der Testphase jederzeit ohne Kosten kündbar.`
        );
      }
      teile.push(
        `${trial === true ? "Danach " : ""}${woche ? "Wochenabo" : "Monatsabo"}, verlängert sich automatisch, jederzeit zum Ende ${woche ? "der Woche" : "des Monats"} kündbar.`
      );
      if (ersetztAbo) {
        teile.push("Dein bisheriges Abo endet dabei, ungenutzte Zeit wird gutgeschrieben.");
      }
      teile.push("Es gelten AGB und Widerrufsbelehrung (schriftbot.com/agb, /widerruf).");
      sessionOptions.custom_text = { submit: { message: teile.join(" ").slice(0, 1200) } };
    }

    // 5. Stripe Session erstellen
    const session = await stripe.checkout.sessions.create(sessionOptions);

    console.log(`✅ ${mode.toUpperCase()} Session erstellt:`, session.id);
    res.json({ url: session.url });
  } catch (err) {
    console.error("❌ Checkout Error:", err);
    res.status(500).json({ error: "Interner Server-Fehler: " + err.message });
  }
});

// =============================================================================
// HILFSFUNKTION: Aktive Stripe-Subscriptions eines Kunden ermitteln
// =============================================================================
async function findActiveSubscriptions(customerId) {
  const subs = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 10,
  });
  return subs.data.filter((s) =>
    ["active", "trialing", "past_due", "unpaid"].includes(s.status)
  );
}

// Für das Admin-Dashboard: Woran ist es gescheitert? Stripe-Fehler mit
// Code (z. B. „Stripe: more_permissions_required: …"), sonst die Meldung.
function fehlerText(err) {
  const quelle = String(err?.type || "").startsWith("Stripe") ? "Stripe" : "Server";
  const code = err?.code ? `${err.code}: ` : "";
  return `${quelle}: ${code}${err?.message || err}`.slice(0, 500);
}

// Was Stripe zu den Kunden kennt, wenn kein laufendes Abo dabei ist —
// z. B. „sub_… canceled (beendet 02.11.2026)". Nur fürs Dashboard.
async function abosBeiStripe(customerIds) {
  try {
    const zeilen = [];
    for (const customerId of customerIds) {
      const subs = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 10,
      });
      for (const s of subs.data) {
        const ende = s.ended_at
          ? ` (beendet ${new Date(s.ended_at * 1000).toLocaleDateString("de-DE")})`
          : "";
        zeilen.push(`${s.id} ${s.status}${ende}`);
      }
    }
    return zeilen.length ? zeilen.join(", ") : "Kein Abo bei Stripe";
  } catch (err) {
    return fehlerText(err);
  }
}

// =============================================================================
// HILFSFUNKTION: Optionales Firebase-ID-Token auslesen (uid oder null)
// =============================================================================
async function uidFromOptionalToken(req) {
  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length)
    : null;
  if (!idToken) return null;
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    return decoded.uid;
  } catch (err) {
    return null;
  }
}

// uid UND die (von Google bestätigte) E-Mail des Tokens.
async function tokenNutzer(req) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  try {
    const d = await admin.auth().verifyIdToken(authHeader.slice(7));
    return { uid: d.uid, email: (d.email || "").toLowerCase() || null };
  } catch {
    return null;
  }
}

// =============================================================================
// BESTÄTIGUNGS-E-MAILS (Vertrag, Kündigung, Widerruf)
// =============================================================================
async function emailZuUid(uid) {
  if (!uid) return null;
  try {
    const snap = await db.collection("users").doc(uid).get();
    if (snap.exists && snap.data().email) return snap.data().email;
    return (await admin.auth().getUser(uid)).email || null;
  } catch (e) {
    return null;
  }
}

async function sendeKuendigungsbestaetigung({ uid, email, begrenzt, ...rest }) {
  const an = email || (await emailZuUid(uid));
  return (begrenzt ? sendeFormularMail : sendeMail)({
    an,
    ...kuendigungsbestaetigung({ email: an, ...rest }),
  });
}

// § 312f Abs. 2 BGB. Stripe schickt Webhooks bei Fehlern erneut — der
// Datensatz je Checkout-Session sorgt dafür, dass trotzdem nur eine
// Bestätigung rausgeht.
async function sendeVertragsbestaetigung(session, sessionWithItems, uid) {
  const ref = db.collection("vertragsbestaetigungen").doc(session.id);
  try {
    await ref.create({
      uid,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (e) {
    return; // schon (oder gerade) versendet
  }

  const posten = sessionWithItems.line_items.data[0];
  const product = posten.price.product;
  const an = session.customer_details?.email || session.customer_email;

  let testphaseBis = null;
  if (session.metadata?.testphase === "ja" && session.subscription) {
    const sub = await stripe.subscriptions.retrieve(session.subscription);
    if (sub.trial_end) testphaseBis = sub.trial_end * 1000;
  }

  const mail = await sendeMail({
    an,
    ...vertragsbestaetigung({
      name: session.customer_details?.name || null,
      tarif: product.metadata?.planName || product.name,
      priceId: posten.price.id,
      produktBeschreibung: product.description,
      preisCent: posten.price.unit_amount,
      intervall: posten.price.recurring?.interval || "month",
      vertragsschluss: session.created * 1000,
      testphaseBis,
      vertragsnummer: session.subscription || session.id,
    }),
  });
  await ref.set({ email: an || null, bestaetigung: mail }, { merge: true });
}

// =============================================================================
// KÜNDIGUNG (§ 312k BGB - Kündigungsbutton)
// Kündigt das Abo zum Ende des laufenden Abrechnungszeitraums (reversibel).
// Kein Login erforderlich: Identifikation wahlweise über eingeloggtes Token
// ODER über die E-Mail-Adresse des Stripe-Kunden.
//
// Gespeichert wird in `cancellations` nur, wenn die Kündigung FEHLGESCHLAGEN
// ist (kein Konto, kein aktives Abo, Stripe-Fehler), damit sich jemand darum
// kümmern kann. Eine gelungene Kündigung steht bei Stripe (cancel_at_period_end
// samt Metadaten) und braucht keinen zweiten Datensatz.
// =============================================================================
async function protokolliereFehlgeschlageneKuendigung(daten) {
  const receivedAt = new Date().toISOString();
  // Auch eine Kündigung, die sich nicht automatisch zuordnen ließ, ist
  // zugegangen und wird bestätigt (§ 312k Abs. 4 BGB).
  const mail = await sendeKuendigungsbestaetigung({
    begrenzt: true,
    uid: daten.uid,
    email: daten.email,
    name: daten.name,
    anmerkung: daten.note,
    eingang: receivedAt,
    ungeklaert: true,
  });
  try {
    await db.collection("cancellations").add({
      status: "fehlgeschlagen",
      ...daten,
      bestaetigung: mail,
      receivedAt,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (e) {
    // Das Protokoll darf die eigentliche Antwort an die Person nie verhindern.
    console.error("❌ Fehlgeschlagene Kündigung ließ sich nicht protokollieren:", e);
  }
}

// Testphase sofort beenden: Abo bei Stripe löschen und den Zugang gleich
// entziehen, nicht erst wenn der Webhook ankommt.
async function beendeTestphaseSofort(sub, metadata) {
  await stripe.subscriptions.update(sub.id, { metadata });
  await stripe.subscriptions.cancel(sub.id);
  if (sub.metadata?.uid) {
    await db.collection("users").doc(sub.metadata.uid).set(
      {
        credits: 0,
        isUnlimited: false,
        plan: "expired",
        lastPaymentStatus: "canceled",
        subscriptionEndDate: new Date().toISOString(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }
}

// -----------------------------------------------------------------------------
// Ohne Anmeldung reicht eine E-Mail-Adresse — und die kennt auch, wer dem
// Inhaber schaden will. Deshalb (seit 06.12.2026):
//   - Angemeldet (Google-Token): sofort und vollständig umgesetzt, wie bisher.
//     Gesucht wird nur am eigenen Konto bzw. an der E-Mail des Tokens.
//   - Ohne Anmeldung: Die Kündigung ist mit dem Klick zugegangen (§ 312k) und
//     wird so umgesetzt, dass sie umkehrbar bleibt — Abo endet zum
//     Laufzeitende, auch eine Testphase erst zu ihrem regulären Ende (es wird
//     nichts abgebucht). Die Bestätigung geht an die E-Mail des Stripe-
//     Kunden, also an den Inhaber, mit einem Link: Testphase sofort beenden
//     oder — wenn er es nicht war — alles zurücknehmen (siehe /antrag).
// -----------------------------------------------------------------------------
const SEITE = "https://schriftbot.com";

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

async function legeAntragAn(daten) {
  const token = crypto.randomBytes(24).toString("hex");
  const ref = await db.collection("antraege").add({
    ...daten,
    status: "offen",
    tokenHash: sha256(token),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { id: ref.id, link: `${SEITE}/antrag?id=${ref.id}&t=${token}` };
}

// Stripe-Kunden zu einer Anfrage: angemeldet nur das eigene Konto (oder die
// bestätigte E-Mail des Tokens), sonst die eingegebene Adresse.
async function kundenFuer({ nutzer, email }) {
  const ids = new Set();
  if (nutzer) {
    const doc = await db.collection("users").doc(nutzer.uid).get();
    const cid = doc.exists ? doc.data().stripeCustomerId : null;
    if (cid) ids.add(cid);
    if (ids.size === 0 && nutzer.email) {
      const c = await stripe.customers.list({ email: nutzer.email, limit: 10 });
      c.data.forEach((k) => ids.add(k.id));
    }
  } else if (email) {
    const c = await stripe.customers.list({ email, limit: 10 });
    c.data.forEach((k) => ids.add(k.id));
  }
  return [...ids];
}

const istEmail = (x) => typeof x === "string" && x.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
const kurz = (x, n) => (typeof x === "string" ? x.slice(0, n) : null) || null;

app.post("/cancel-subscription", begrenzung("kuendigen", 5, STUNDE), async (req, res) => {
  const email = istEmail(req.body?.email) ? req.body.email.trim() : null;
  const name = kurz(req.body?.name, 200);
  const note = kurz(req.body?.note, 1000);
  let uid = null;
  let customerIds = [];
  try {
    const nutzer = await tokenNutzer(req);
    uid = nutzer?.uid || null;

    if (!nutzer && !email) {
      return res.status(400).json({
        error: "Bitte gib die E-Mail-Adresse an, mit der du dein Abo abgeschlossen hast.",
      });
    }

    customerIds = await kundenFuer({ nutzer, email });

    if (customerIds.length === 0) {
      await protokolliereFehlgeschlageneKuendigung({
        uid, email, name, note, grund: "kein-konto",
      });
      return res.status(404).json({
        error:
          "Zu diesen Angaben wurde kein Konto gefunden. Bitte prüfe die E-Mail-Adresse oder kontaktiere schriftbot@gmail.com.",
      });
    }

    const receivedAt = new Date().toISOString();
    let canceledCount = 0;
    let endDate = null;
    let sofortBeendet = false;
    const geaendert = []; // für „zurücknehmen“: { id, testSofort }

    for (const customerId of customerIds) {
      for (const sub of await findActiveSubscriptions(customerId)) {
        const canceledMeta = {
          ...sub.metadata,
          canceled_via: nutzer ? "app_button" : "public_form",
          canceled_at: receivedAt,
        };
        const testSofort =
          sub.status === "trialing" && sub.metadata?.testphase_kuendigung === "sofort";

        if (testSofort && nutzer) {
          await beendeTestphaseSofort(sub, canceledMeta);
          canceledCount += 1;
          sofortBeendet = true;
          endDate = receivedAt;
          continue;
        }

        const warSchon = sub.cancel_at_period_end === true;
        const updated = await stripe.subscriptions.update(sub.id, {
          cancel_at_period_end: true,
          metadata: canceledMeta,
        });
        canceledCount += 1;
        if (!warSchon) geaendert.push({ id: sub.id, testSofort });
        const ende =
          updated.status === "trialing" && updated.trial_end
            ? updated.trial_end
            : updated.items?.data?.[0]?.current_period_end ?? updated.current_period_end;
        if (ende) endDate = new Date(ende * 1000).toISOString();
      }
    }

    if (canceledCount === 0) {
      await protokolliereFehlgeschlageneKuendigung({
        uid, email, name, note, customerIds,
        grund: "kein-aktives-abo",
        stripeStatus: await abosBeiStripe(customerIds),
      });
      return res.status(404).json({
        error: "Es wurde kein aktives Abonnement gefunden. Möglicherweise ist es bereits gekündigt.",
      });
    }

    if (uid) {
      await db.collection("users").doc(uid).set(
        { cancelRequestedAt: receivedAt, cancelAtPeriodEnd: !sofortBeendet },
        { merge: true }
      );
    }

    // Ohne Anmeldung: Link für den Inhaber.
    let pruefung = null;
    if (!nutzer && geaendert.length) {
      const antrag = await legeAntragAn({
        typ: "kuendigung",
        email,
        name,
        customerIds,
        subs: geaendert,
        receivedAt,
      });
      pruefung = {
        link: antrag.link,
        testphase: geaendert.some((g) => g.testSofort),
      };
    }

    // Bestätigung in Textform (§ 312k Abs. 4 BGB) — ohne Anmeldung an die
    // Adresse des Stripe-Kunden, nicht an eine beliebige Eingabe.
    const an = nutzer
      ? email || nutzer.email
      : (await stripe.customers.retrieve(customerIds[0]))?.email || email;
    const mail = await sendeFormularMail({
      an,
      ...kuendigungsbestaetigung({
        email: an,
        name,
        anmerkung: note,
        eingang: receivedAt,
        vertragsende: endDate,
        sofortBeendet,
        pruefung,
      }),
    });
    if (!mail.ok) {
      await db
        .collection("cancellations")
        .add({
          status: "bestaetigung-fehlgeschlagen",
          uid, email, name, customerIds, endDate,
          bestaetigung: mail,
          receivedAt,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        })
        .catch((e) => console.error("❌ Protokoll fehlgeschlagen:", e));
    }
    return res.json({
      success: true,
      endDate,
      receivedAt,
      canceledCount,
      sofortBeendet,
      pruefung: Boolean(pruefung),
      testphaseWartet: Boolean(pruefung?.testphase),
    });
  } catch (err) {
    console.error("❌ Fehler bei /cancel-subscription:", err);
    await protokolliereFehlgeschlageneKuendigung({
      uid, email, name, note, customerIds,
      grund: "fehler",
      fehler: fehlerText(err),
    });
    return res.status(500).json({ error: "Kündigung fehlgeschlagen. Bitte versuche es erneut oder schreib an schriftbot@gmail.com." });
  }
});

// =============================================================================
// WIDERRUF (§ 356a BGB - Widerrufsbutton, Pflicht seit 19.06.2026)
// Nimmt die Widerrufserklärung entgegen, dokumentiert sie mit Zeitstempel und
// bestätigt den Eingang. Kein Login erforderlich.
// Bewusst KEIN automatischer Storno/Refund: Ob der Widerruf wirksam ist (z. B.
// innerhalb der Frist) und ob/wie viel zu erstatten ist (§ 357 BGB), prüft der
// Anbieter. Die Erstattung erfolgt binnen 14 Tagen ab Eingang.
// Ausnahme Testphase: Sie ist höchstens TRIAL_DAYS alt, der Widerruf also
// sicher in der Frist, und erstattet werden muss nichts. Sie endet sofort
// samt Zugang — sonst würde Stripe nach Ablauf trotzdem abbuchen.
// =============================================================================
/* Widerruf automatisch umsetzen — kein Handgriff nötig:
   - Testphase: endet sofort, es wird nichts abgebucht.
   - Bezahltes Abo, Vertragsschluss höchstens 14 Tage her: endet sofort,
     alle Zahlungen seit Vertragsschluss gehen über Stripe zurück (§ 357
     BGB). Wertersatz entfällt, weil kein ausdrücklicher Wunsch nach
     sofortigem Beginn samt Kenntnisnahme vorliegt (§ 357a BGB).
   - Älter als 14 Tage: Die Frist ist vorbei — der Widerruf wird als
     Kündigung zum Ende des laufenden Zeitraums behandelt.
   Vertragsschluss = Beginn des Abos bei Stripe (start_date). */
const WIDERRUFSFRIST_MS = 14 * 24 * 60 * 60 * 1000;

async function erstatteZahlungenSeit(customerId, seitSek) {
  let erstattetCent = 0;
  const charges = await stripe.charges.list({
    customer: customerId,
    created: { gte: seitSek - 60 },
    limit: 100,
  });
  for (const c of charges.data) {
    if (c.status !== "succeeded" || !c.paid) continue;
    const offen = c.amount - (c.amount_refunded || 0);
    if (offen <= 0) continue;
    await stripe.refunds.create(
      { charge: c.id, amount: offen, reason: "requested_by_customer", metadata: { grund: "widerruf" } },
      { idempotencyKey: `widerruf-${c.id}-${offen}` }
    );
    erstattetCent += offen;
  }
  return erstattetCent;
}

async function setzeWiderrufUm({ customerIds }) {
  const ergebnis = {
    testphaseBeendet: false,
    sofortBeendet: false,
    erstattetCent: 0,
    verspaetetEnde: null,
    abosGefunden: 0,
  };
  const jetzt = Date.now();

  for (const customerId of customerIds) {
    for (const sub of await findActiveSubscriptions(customerId)) {
      ergebnis.abosGefunden += 1;
      const meta = {
        ...sub.metadata,
        canceled_via: "widerruf",
        canceled_at: new Date().toISOString(),
      };

      if (sub.status === "trialing") {
        await beendeTestphaseSofort(sub, meta);
        ergebnis.testphaseBeendet = true;
        continue;
      }

      const vertragsschlussMs = sub.start_date * 1000;
      if (jetzt - vertragsschlussMs <= WIDERRUFSFRIST_MS) {
        await beendeTestphaseSofort(sub, meta); // beendet Abo + Zugang sofort
        ergebnis.sofortBeendet = true;
        ergebnis.erstattetCent += await erstatteZahlungenSeit(
          customerId,
          sub.start_date
        );
        continue;
      }

      // Frist abgelaufen: als Kündigung zum Laufzeitende behandeln.
      const updated = await stripe.subscriptions.update(sub.id, {
        cancel_at_period_end: true,
        metadata: { ...meta, widerruf_verspaetet: "ja" },
      });
      const ende = updated.items?.data?.[0]?.current_period_end;
      if (ende) ergebnis.verspaetetEnde = new Date(ende * 1000).toISOString();
    }
  }
  return ergebnis;
}

// Ohne Anmeldung wird ein Widerruf nicht sofort umgesetzt (Abo-Ende und
// Erstattung lassen sich nicht zurückdrehen), sondern frühestens nach
// WIDERRUF_WARTEZEIT_MS — oder sofort, wenn der Inhaber den Link in der
// Mail bestätigt. Der Widerruf ist trotzdem mit dem Klick zugegangen; die
// Erstattungsfrist von 14 Tagen bleibt weit eingehalten.
const WIDERRUF_WARTEZEIT_MS = 24 * 60 * 60 * 1000;
// Der Cron (vercel.json) läuft täglich um 05:00 UTC.
function naechsterLauf(abMs) {
  const d = new Date(abMs);
  const lauf = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 5, 0, 0);
  return lauf >= abMs ? lauf : lauf + 24 * 60 * 60 * 1000;
}

async function fuehreWiderrufAus(withdrawalId, customerIds, mailDaten) {
  const ref = db.collection("withdrawals").doc(withdrawalId);
  let ergebnis = null;
  let umsetzungFehler = null;
  try {
    ergebnis = await setzeWiderrufUm({ customerIds });
    await ref.update({
      status: ergebnis.abosGefunden ? "umgesetzt" : "kein_abo",
      testphaseBeendet: ergebnis.testphaseBeendet,
      sofortBeendet: ergebnis.sofortBeendet,
      erstattetCent: ergebnis.erstattetCent,
      verspaetetEnde: ergebnis.verspaetetEnde,
      umgesetztAt: new Date().toISOString(),
    });
  } catch (e) {
    console.error("❌ Widerruf nicht automatisch umgesetzt:", e);
    umsetzungFehler = fehlerText(e);
    await ref.update({ status: "fehler", umsetzungFehler }).catch(() => {});
  }
  const mail = await sendeMail({
    an: mailDaten.email,
    ...widerrufsbestaetigung({
      ...mailDaten,
      testphaseBeendet: Boolean(ergebnis?.testphaseBeendet),
      sofortBeendet: Boolean(ergebnis?.sofortBeendet),
      erstattetCent: ergebnis?.erstattetCent || 0,
      verspaetetEnde: ergebnis?.verspaetetEnde || null,
      offen: Boolean(umsetzungFehler) || (ergebnis && !ergebnis.abosGefunden),
    }),
  });
  await ref.update({ bestaetigung: mail }).catch(() => {});
  return { ergebnis, umsetzungFehler };
}

app.post("/withdraw-contract", begrenzung("widerruf", 5, STUNDE), async (req, res) => {
  try {
    const email = istEmail(req.body?.email) ? req.body.email.trim() : null;
    const name = kurz(req.body?.name, 200);
    const orderInfo = kurz(req.body?.orderInfo, 500);
    const message = kurz(req.body?.message, 2000);
    const nutzer = await tokenNutzer(req);
    const uid = nutzer?.uid || null;

    if (!email && !nutzer) {
      return res.status(400).json({
        error: "Bitte gib die E-Mail-Adresse deiner Bestellung an.",
      });
    }

    const receivedAt = new Date().toISOString();
    const ref = await db.collection("withdrawals").add({
      uid,
      email,
      name,
      orderInfo,
      message,
      angemeldet: Boolean(nutzer),
      status: "eingegangen",
      receivedAt,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`📩 Widerruf eingegangen (${ref.id})${nutzer ? " angemeldet" : ""}`);

    const customerIds = await kundenFuer({ nutzer, email });
    let aktiv = 0;
    for (const cid of customerIds) aktiv += (await findActiveSubscriptions(cid)).length;

    const kundenMail = customerIds.length
      ? (await stripe.customers.retrieve(customerIds[0]))?.email || null
      : null;
    const empfaenger = nutzer ? email || nutzer.email : kundenMail || email;
    const mailDaten = {
      referenz: ref.id,
      name,
      email: empfaenger,
      vertrag: orderInfo,
      nachricht: message,
      eingang: receivedAt,
    };

    // Angemeldet oder nichts Laufendes zu beenden: sofort, wie bisher.
    if (nutzer || aktiv === 0) {
      let ergebnis = null;
      if (aktiv === 0) {
        // Nichts zu beenden: nur Eingang bestätigen, „wir prüfen“.
        await ref.update({ status: "kein_abo" });
        const mail = await sendeFormularMail({
          an: empfaenger,
          ...widerrufsbestaetigung({ ...mailDaten, offen: true }),
        });
        await ref.update({ bestaetigung: mail }).catch(() => {});
      } else {
        ({ ergebnis } = await fuehreWiderrufAus(ref.id, customerIds, mailDaten));
      }
      return res.json({
        success: true,
        reference: ref.id,
        receivedAt,
        testphaseBeendet: Boolean(ergebnis?.testphaseBeendet),
        sofortBeendet: Boolean(ergebnis?.sofortBeendet),
        erstattetCent: ergebnis?.erstattetCent || 0,
        verspaetetEnde: ergebnis?.verspaetetEnde || null,
      });
    }

    // Ohne Anmeldung: vormerken, Inhaber per Mail fragen.
    const ausfuehrenAb = Date.now() + WIDERRUF_WARTEZEIT_MS;
    const geplant = naechsterLauf(ausfuehrenAb);
    const antrag = await legeAntragAn({
      typ: "widerruf",
      withdrawalId: ref.id,
      customerIds,
      mailDaten,
      receivedAt,
      ausfuehrenAb,
    });
    await ref.update({ status: "wartet_auf_bestaetigung", antragId: antrag.id, geplant: new Date(geplant).toISOString() });
    const mail = await sendeFormularMail({
      an: empfaenger,
      ...widerrufsbestaetigung({ ...mailDaten, pruefung: { link: antrag.link, geplant } }),
    });
    await ref.update({ bestaetigung: mail }).catch(() => {});
    return res.json({
      success: true,
      reference: ref.id,
      receivedAt,
      pruefung: true,
      geplant: new Date(geplant).toISOString(),
    });
  } catch (err) {
    console.error("❌ Fehler bei /withdraw-contract:", err);
    return res.status(500).json({
      error: "Widerruf konnte nicht übermittelt werden. Bitte versuche es erneut oder schreib an schriftbot@gmail.com.",
    });
  }
});

// =============================================================================
// /antrag — der Link aus der Mail (Seite schriftbot.com/antrag)
// -----------------------------------------------------------------------------
// Bewusst POST mit Knopf auf der Seite statt eines direkten GET-Links:
// Mail-Scanner (z. B. Outlook Safe Links) rufen Links vorab auf und hätten
// sonst Kündigungen bestätigt oder zurückgenommen.
// =============================================================================
async function ladeAntrag(id, token) {
  if (typeof id !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(id)) return null;
  if (typeof token !== "string" || !/^[0-9a-f]{48}$/.test(token)) return null;
  const snap = await db.collection("antraege").doc(id).get();
  if (!snap.exists) return null;
  const a = Buffer.from(snap.data().tokenHash || "", "hex");
  const b = Buffer.from(sha256(token), "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return snap;
}

// Status atomar von „offen“ weiterschalten — verhindert doppeltes Ausführen
// (zwei Klicks, Klick und Cron gleichzeitig).
async function uebernimm(ref, neu) {
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists || s.data().status !== "offen") return false;
    tx.update(ref, { status: neu, [`${neu}At`]: new Date().toISOString() });
    return true;
  });
}

app.post("/antrag", begrenzung("antrag", 30, STUNDE), async (req, res) => {
  try {
    const { id, t, aktion } = req.body || {};
    const snap = await ladeAntrag(id, t);
    if (!snap) return res.status(404).json({ error: "Dieser Link ist ungültig." });
    const a = snap.data();

    if (aktion === "info") {
      return res.json({
        typ: a.typ,
        status: a.status,
        receivedAt: a.receivedAt,
        geplant: a.ausfuehrenAb ? new Date(naechsterLauf(a.ausfuehrenAb)).toISOString() : null,
        testphase: (a.subs || []).some((x) => x.testSofort),
      });
    }

    if (a.typ === "kuendigung") {
      if (aktion === "bestaetigen") {
        if (!(await uebernimm(snap.ref, "bestaetigt"))) {
          return res.status(409).json({ error: "Das wurde schon erledigt.", status: a.status });
        }
        let sofortBeendet = false;
        for (const x of a.subs || []) {
          if (!x.testSofort) continue;
          const sub = await stripe.subscriptions.retrieve(x.id);
          if (sub.status === "trialing") {
            await beendeTestphaseSofort(sub, { ...sub.metadata, sofort_bestaetigt_at: new Date().toISOString() });
            sofortBeendet = true;
          }
        }
        return res.json({ ok: true, status: "bestaetigt", sofortBeendet });
      }
      if (aktion === "zuruecknehmen") {
        if (!(await uebernimm(snap.ref, "zurueckgenommen"))) {
          return res.status(409).json({ error: "Das lässt sich nicht mehr zurücknehmen.", status: a.status });
        }
        let zurueck = 0;
        for (const x of a.subs || []) {
          const sub = await stripe.subscriptions.retrieve(x.id);
          if (["active", "trialing", "past_due"].includes(sub.status) && sub.cancel_at_period_end) {
            await stripe.subscriptions.update(sub.id, {
              cancel_at_period_end: false,
              metadata: { canceled_via: "", canceled_at: "", kuendigung_zurueckgenommen_at: new Date().toISOString() },
            });
            zurueck += 1;
          }
        }
        console.log(`↩️ Kündigung ${snap.id} zurückgenommen (${zurueck} Abo)`);
        return res.json({ ok: true, status: "zurueckgenommen", zurueck });
      }
    }

    if (a.typ === "widerruf") {
      if (aktion === "bestaetigen") {
        if (!(await uebernimm(snap.ref, "ausgefuehrt"))) {
          return res.status(409).json({ error: "Das wurde schon erledigt.", status: a.status });
        }
        const { ergebnis, umsetzungFehler } = await fuehreWiderrufAus(a.withdrawalId, a.customerIds, a.mailDaten);
        return res.json({
          ok: !umsetzungFehler,
          status: "ausgefuehrt",
          testphaseBeendet: Boolean(ergebnis?.testphaseBeendet),
          sofortBeendet: Boolean(ergebnis?.sofortBeendet),
          erstattetCent: ergebnis?.erstattetCent || 0,
          verspaetetEnde: ergebnis?.verspaetetEnde || null,
        });
      }
      if (aktion === "zuruecknehmen") {
        if (!(await uebernimm(snap.ref, "zurueckgenommen"))) {
          return res.status(409).json({ error: "Der Widerruf ist schon umgesetzt.", status: a.status });
        }
        await db.collection("withdrawals").doc(a.withdrawalId)
          .update({ status: "zurueckgenommen", zurueckgenommenAt: new Date().toISOString() })
          .catch(() => {});
        console.log(`↩️ Widerruf ${a.withdrawalId} zurückgenommen`);
        return res.json({ ok: true, status: "zurueckgenommen" });
      }
    }

    return res.status(400).json({ error: "Unbekannte Aktion" });
  } catch (err) {
    console.error("❌ Fehler bei /antrag:", err);
    return res.status(500).json({ error: "Das hat nicht geklappt. Bitte versuche es erneut." });
  }
});

// Täglich (vercel.json): vorgemerkte Widerrufe ohne Rückmeldung umsetzen.
// Ist CRON_SECRET gesetzt, schickt Vercel es mit. Ohne ist der Aufruf
// trotzdem harmlos — er setzt nur um, was ohnehin fällig ist — und wird
// auf einmal in 10 Minuten begrenzt. Lesevorgänge: so viele, wie offene
// Widerrufe warten (meist keiner).
app.get("/cron/widerrufe", begrenzung("cron", 1, 10 * MINUTE), async (req, res) => {
  const geheim = process.env.CRON_SECRET;
  if (geheim && req.headers.authorization !== `Bearer ${geheim}`) {
    return res.status(401).json({ error: "Nicht autorisiert" });
  }
  try {
    const snap = await db
      .collection("antraege")
      .where("typ", "==", "widerruf")
      .where("status", "==", "offen")
      .limit(50)
      .get();
    let ausgefuehrt = 0;
    for (const d of snap.docs) {
      const a = d.data();
      if (!(a.ausfuehrenAb <= Date.now())) continue;
      if (!(await uebernimm(d.ref, "ausgefuehrt"))) continue;
      await fuehreWiderrufAus(a.withdrawalId, a.customerIds, a.mailDaten);
      ausgefuehrt += 1;
    }
    console.log(`⏰ Cron Widerrufe: ${snap.size} offen, ${ausgefuehrt} umgesetzt`);
    res.json({ offen: snap.size, ausgefuehrt });
  } catch (err) {
    console.error("❌ Cron Widerrufe:", err);
    res.status(500).json({ error: "Fehler" });
  }
});

// Endpunkt zum Vorbereiten der Löschung (Stripe & Firestore)
/* Alle Unterordner eines Dokuments leeren. Firestore kennt kein rekursives
   Löschen über die normale API, und ein gelöschtes Dokument nimmt seine
   Unterordner nicht mit. In Stapeln, weil ein Batch höchstens 500 Schreib-
   vorgänge fasst. */
async function loescheUnterordner(docRef) {
  const collections = await docRef.listCollections();
  for (const coll of collections) {
    const snap = await coll.get();
    for (let i = 0; i < snap.docs.length; i += 400) {
      const batch = db.batch();
      snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  }
}

app.post("/delete-user-data", async (req, res) => {
  // Identität per Firebase-ID-Token prüfen: Nur der eingeloggte Nutzer
  // selbst darf seine Daten löschen (UID kommt aus dem Token, nie aus dem Body).
  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length)
    : null;

  if (!idToken) {
    return res.status(401).json({ error: "Nicht autorisiert" });
  }

  let uid;
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    uid = decoded.uid;
  } catch (err) {
    console.error("Ungültiges ID-Token bei Löschanfrage:", err.message);
    return res.status(401).json({ error: "Nicht autorisiert" });
  }

  try {
    const userRef = db.collection("users").doc(uid);
    const userDoc = await userRef.get();

    if (userDoc.exists) {
      const userData = userDoc.data();

      // 1. Stripe-Kunde löschen (beendet sofort alle Abos)
      if (userData.stripeCustomerId) {
        try {
          await stripe.customers.del(userData.stripeCustomerId);
          console.log(`Stripe Customer ${userData.stripeCustomerId} gelöscht.`);
        } catch (stripeErr) {
          console.error("Stripe Fehler beim Löschen:", stripeErr);
          // Wir machen trotzdem weiter, falls der Kunde bei Stripe nicht existiert
        }
      }

      // 2. Firestore-Daten löschen
      // Bewusst NICHT mit gelöscht: der Eintrag in downloadGrants. Er enthält
      // nur einen Hash der UID und einen Zeitstempel — kein Name, keine
      // E-Mail, kein Inhalt. Ohne ihn wäre "Konto löschen und neu anmelden"
      // der nächste Weg zu immer neuen Gratis-Downloads, der Zweck besteht
      // also fort (Art. 17 Abs. 1 lit. a DSGVO).
      //
      // Firestore löscht Unterordner NICHT mit dem darüberliegenden Dokument —
      // sie blieben als Waisen liegen. Betroffen sind "payments" und
      // "handschrift"; letzteres enthält die gezeichnete Handschrift, also ein
      // sehr persönliches Merkmal. Deshalb hier ausdrücklich einsammeln.
      await loescheUnterordner(userRef);
      await userRef.delete();
      // Bewertung und (alte) Ranglisten-Einträge hängen nicht am Nutzerdokument,
      // gehören aber genauso zum Konto (Datenschutzerklärung Ziffern 9, 10).
      await db.collection("feedback").doc(uid).delete();
      const spiele = await db.collection("leaderboards").listDocuments();
      await Promise.all(
        spiele.map((spiel) => spiel.collection("entries").doc(uid).delete())
      );
      console.log(`Firestore Daten für ${uid} gelöscht.`);
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Löschfehler:", err);
    res.status(500).json({ error: "Fehler beim Bereinigen der Daten" });
  }
});

// =============================================================================
// BEWERTUNGEN (öffentliche Zusammenfassung)
// -----------------------------------------------------------------------------
// Die Startseite zeigt Durchschnitt und Anzahl der Bewertungen. Die einzelnen
// Feedback-Dokumente enthalten E-Mail-Adressen und dürfen deshalb nicht
// öffentlich lesbar sein — der Server rechnet nur die Kennzahlen aus und gibt
// sonst nichts heraus. Firestore zählt dabei selbst (Aggregation), es werden
// also keine 2.000 Dokumente geladen. Zehn Minuten Cache reichen völlig.
// =============================================================================
const RATINGS_TTL_MS = 10 * 60 * 1000;
let ratingsCache = null; // { at, body }

app.get("/ratings-summary", async (req, res) => {
  try {
    if (!ratingsCache || Date.now() - ratingsCache.at > RATINGS_TTL_MS) {
      const snap = await db
        .collection("feedback")
        .aggregate({
          count: admin.firestore.AggregateField.count(),
          average: admin.firestore.AggregateField.average("rating"),
        })
        .get();
      const { count, average } = snap.data();
      ratingsCache = {
        at: Date.now(),
        body: { count, average: Math.round((average || 0) * 100) / 100 },
      };
    }
    res.set(
      "Cache-Control",
      "public, max-age=300, s-maxage=600, stale-while-revalidate=3600"
    );
    res.json(ratingsCache.body);
  } catch (err) {
    console.error("Bewertungen konnten nicht gezählt werden:", err);
    res.status(500).json({ error: "Bewertungen nicht verfügbar" });
  }
});

// =============================================================================
// ADMIN: TESTPHASE IN ZAHLEN (/admin auf der Seite)
// -----------------------------------------------------------------------------
// Nur drei Fragen: Wie oft wurde das Testangebot gezeigt, wie oft geklickt,
// wie oft wurde danach bezahlt — getrennt nach dem alten Angebot (7 Tage,
// Monatsabo) und dem neuen (3 Tage, Wochenabo, seit NEUES_ANGEBOT_AB).
//
// Firestore: genau EIN Lesevorgang (metrics/site_stats). Angezeigt/geklickt
// zählt die Seite dort als Gesamt- und Tageszähler; „neu" ist die Summe der
// Tage ab dem Umstieg, „alt" der Rest. Testphasen und Zahlungen kommen von
// Stripe. Alles 15 Minuten im Speicher.
// =============================================================================
const ADMIN_UIDS = ["Z6VuBXz4RFfQUYBvqhKIZDND2T93"];
const NEUES_ANGEBOT_AB = "2026-12-06"; // UTC-Datum des Umstiegs auf 3 Tage
const ADMIN_TTL_MS = 15 * 60 * 1000;
let adminCache = null; // { at, body }

function aufteilen(site, feld) {
  const gesamt = site[feld] || 0;
  const tage = site[`daily_${feld}`] || {};
  const neu = Object.entries(tage)
    .filter(([tag]) => tag >= NEUES_ANGEBOT_AB)
    .reduce((s, [, n]) => s + (n || 0), 0);
  return { alt: Math.max(0, gesamt - neu), neu };
}

// Kalendertag in deutscher Zeit (YYYY-MM-DD) zu einem Stripe-Zeitstempel.
const berlinTag = (ms) => new Date(ms).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });

// Testphasen eines Preises bei Stripe: gestartet (gesamt und pro Tag), läuft
// noch, bezahlt. Rechnungen werden nur für beendete Abos nachgeschlagen — ein
// aktives Abo nach der Testphase hat seine erste Rechnung schon bezahlt.
// Fehler werfen nicht: Sie stehen in z.fehler, damit ein Angebot nicht das
// ganze Dashboard mitreißt.
async function testphasenBeiStripe(priceId) {
  const z = { gestartet: 0, laeuft: 0, bezahlt: 0, proTag: {}, fehler: null };
  if (!priceId) return z;
  const nachzusehen = [];
  try {
    for await (const sub of stripe.subscriptions.list({
      price: priceId,
      status: "all",
      limit: 100,
    })) {
      if (!sub.trial_start) continue;
      z.gestartet++;
      const tag = berlinTag(sub.trial_start * 1000);
      z.proTag[tag] = (z.proTag[tag] || 0) + 1;
      if (sub.status === "trialing") z.laeuft++;
      else if (sub.status === "active") z.bezahlt++;
      else nachzusehen.push(sub.id);
    }
  } catch (err) {
    console.error("Admin: Abos bei Stripe:", err);
    z.fehler = `Abos: ${err?.message || err}`;
    return z;
  }
  try {
    for (let i = 0; i < nachzusehen.length; i += 5) {
      const treffer = await Promise.all(
        nachzusehen.slice(i, i + 5).map(async (id) => {
          const inv = await stripe.invoices.list({ subscription: id, status: "paid", limit: 5 });
          return inv.data.some((x) => x.amount_paid > 0);
        })
      );
      z.bezahlt += treffer.filter(Boolean).length;
    }
  } catch (err) {
    console.error("Admin: Rechnungen bei Stripe:", err);
    z.fehler = `Rechnungen: ${err?.message || err}`;
  }
  return z;
}

app.get("/admin/dashboard", async (req, res) => {
  const uid = await uidFromOptionalToken(req);
  if (!uid || !ADMIN_UIDS.includes(uid)) {
    return res.status(403).json({ error: "Kein Zugriff" });
  }
  try {
    if (!adminCache || Date.now() - adminCache.at > ADMIN_TTL_MS) {
      const [siteSnap, alt, neu] = await Promise.all([
        db.collection("metrics").doc("site_stats").get().catch((err) => {
          console.error("Admin: site_stats:", err);
          return null;
        }),
        testphasenBeiStripe(TRIAL_PRICE_IDS[0]),
        testphasenBeiStripe(WOCHE_UNLIMITED_PRICE),
      ]);
      const site = siteSnap?.data?.() || {};
      const gezeigt = aufteilen(site, "trial_offer_shown");
      const geklickt = aufteilen(site, "trial_offer_clicked");
      const jetzt = Date.now();
      const heute = berlinTag(jetzt);
      const gestern = berlinTag(jetzt - 24 * 60 * 60 * 1000);
      const zeile = (name, gz, gk, s) => ({
        name,
        gezeigt: gz,
        geklickt: gk,
        ...s,
        heute: s.proTag[heute] || 0,
        gestern: s.proTag[gestern] || 0,
      });
      const body = {
        stand: new Date(jetzt).toISOString(),
        neuAb: NEUES_ANGEBOT_AB,
        heute,
        gestern,
        angebote: [
          zeile("3 Tage gratis (Wochenabo)", gezeigt.neu, geklickt.neu, neu),
          zeile("7 Tage gratis (Monatsabo)", gezeigt.alt, geklickt.alt, alt),
        ],
      };
      // Mit Fehlern nur kurz merken, damit der nächste Aufruf es neu versucht.
      const fehlerhaft = !siteSnap || alt.fehler || neu.fehler;
      adminCache = { at: fehlerhaft ? jetzt - ADMIN_TTL_MS + 60 * 1000 : jetzt, body };
    }
    res.set("Cache-Control", "no-store");
    res.json(adminCache.body);
  } catch (err) {
    console.error("Admin-Zahlen fehlgeschlagen:", err);
    res.status(500).json({ error: `Zahlen nicht verfügbar: ${err?.message || err}` });
  }
});
// =============================================================================
// HEALTH CHECK
// =============================================================================
app.get("/", (req, res) =>
  res.json({ status: "active", timestamp: new Date().toISOString() })
);

console.log(`Node ${process.version}`);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server läuft auf Port ${PORT}`));
