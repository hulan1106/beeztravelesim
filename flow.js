const db = require("./db");
const byl = require("./byl");
const msg = require("./messenger");
const esimaccess = require("./esimaccess");
const bank = require("./esimbank");

// Maps what a customer types to the exact `destination` string in esim_plans
// (must match the xlsx column verbatim). China has multiple listed products —
// "China mainland" is the plain single-country plan; the mainland+HK+Macao
// and mainland+Japan+Korea bundles are separate products, deliberately not
// wired to this trigger. Same logic applies to other bundled rows
// (e.g. "USA & Canada", "Australia & New Zealand") — deliberately left out
// so triggers only match the single-country plans.
const DESTINATION_TRIGGERS = {
  "China mainland": [
    "china", "хятад", "cn", "hyatad", "hytad", "khyatad", "khytad",
    // cities
    "beijing", "peking", "бээжин", "beejin", "shanghai", "шанхай",
    "guangzhou", "гуанжоу", "shenzhen", "шэньжэнь", "chengdu", "чэнду",
    "hangzhou", "хангжоу", "xian", "сиань", "эрээн", "erenhot", "erlian",
  ],
  "South Korea": [
    "korea", "солонгос", "kr", "solongos",
    "seoul", "сөүл", "busan", "пусан", "jeju", "чэжү",
  ],
  "Japan": [
    "japan", "япон", "jp", "yapon",
    "tokyo", "токио", "osaka", "осака", "kyoto", "киото",
  ],
  "Russia": [
    "russia", "орос", "ru", "oros",
    "moscow", "москва", "irkutsk", "иркутск", "ulan-ude", "улаан-үд",
    "petersburg", "петербург",
  ],
  "Germany": [
    "germany", "герман", "de",
    "berlin", "берлин", "munich", "мюнхен", "frankfurt", "франкфурт",
  ],
  "United States": [
    "usa", "america", "америк", "us",
    "new york", "нью-йорк", "los angeles", "лос анжелес", "chicago", "чикаго",
  ],
  "Kazakhstan": ["kazakhstan", "казахстан", "kz", "almaty", "алматы", "astana", "астана"],
  "Thailand": [
    "thailand", "тайланд", "th",
    "bangkok", "бангкок", "phuket", "пхукет", "pattaya", "паттайа",
  ],
  "Turkey": ["turkey", "turkiye", "турк", "tr", "istanbul", "стамбул", "ankara", "анкара"],
  "Vietnam": ["vietnam", "вьетнам", "vn", "hanoi", "ханой"],
  "Canada": ["canada", "канад", "ca", "toronto", "торонто", "vancouver", "ванкувер"],
  "Qatar": ["qatar", "катар", "qa", "doha", "доха"],
  "Czech Republic": ["czech", "чех", "cz", "prague", "прага"],
  "Australia": ["australia", "австрали", "au", "sydney", "сидней", "melbourne", "мельбурн"],
  "United Arab Emirates": ["uae", "dubai", "дубай", "арабын нэгдсэн эмират", "abu dhabi", "абу даби"],
  "Georgia": ["georgia", "гүрж", "ge", "tbilisi", "тбилиси"],
  "Indonesia": ["indonesia", "индонез", "id", "bali", "бали", "jakarta", "жакарта"],
  "Italy": ["italy", "итали", "ital", "rome", "милан", "milan"],
  "India": ["india", "энэтхэг", "delhi", "дели", "mumbai", "мумбай"],
};

// Display label used in bot replies — separate from the DB `destination` key
// so DB values can read naturally in Mongolian to the customer.
const DISPLAY_NAMES = {
  "China mainland": "Хятад",
  "South Korea": "Солонгос",
  "Japan": "Япон",
  "Russia": "Орос",
  "Germany": "Герман",
  "United States": "Америк",
  "Kazakhstan": "Казахстан",
  "Thailand": "Тайланд",
  "Turkey": "Турк",
  "Vietnam": "Вьетнам",
  "Canada": "Канад",
  "Qatar": "Катар",
  "Czech Republic": "Чех",
  "Australia": "Австрали",
  "United Arab Emirates": "АНЭУ",
  "Georgia": "Гүрж",
  "Indonesia": "Индонез",
  "Italy": "Итали",
};

const USAGE_TRIGGERS = [
  "үлдэгдэл шалгах",
  "дата шалгах",
  "дата авах",
  "дата нэмэх",
  "дата авъя",
  "дата нэмье",
  "check usage",
  "usage",
  "үлдэгдэл",
  "uldegdel",
   "vldegdel",
   "data",
   "data nemeh",
];

// Greetings / "start" words. These ALWAYS show the main menu and reset the
// conversation, even if the customer was stuck on another step.
const GREETING_TRIGGERS = [
  "hi", "hello", "hey", "hii", "helo", "menu", "start", "help",
  "сайн уу", "сайн байна уу", "сайнуу", "сайн байна уу?", "sain uu", "sainuu",
  "sain baina uu", "ehleh", "эхлэх", "эхлэе", "цэс", "меню", "тусламж",
];

// Clears the remembered daily-plan choice. Spread into upsertConversation calls.
const CLEAR_DAILY = { daily_code: null, daily_days: null, daily_price_mnt: null };

function isGreeting(text) {
  const t = (text || "").trim().toLowerCase().replace(/[!?.,]+$/g, "").trim();
  return GREETING_TRIGGERS.includes(t);
}

// --- "ХЯЗГААРГҮЙ" (UNLIMITED) → automatically picks the 2 GB/day plan ---
// Matches ү/у and ө/о variants and common typos by checking for the word stem.
function isUnlimitedMessage(text) {
  const t = (text || "")
    .toLowerCase()
    .replace(/ү/g, "у")
    .replace(/ө/g, "о")
    .replace(/ё/g, "е");
  return (
    t.includes("хязгаар") ||
    t.includes("хязгаа") ||
    t.includes("хязгр") ||
    t.includes("hyazgaar") ||
    t.includes("hezgaar") ||
    t.includes("hyzgaar") ||
    t.includes("unlimited")
  );
}

// True if the message reads like a question ("Хязгааргүй байгаа юу?").
// (\b doesn't work with Cyrillic in JS, so whitespace/end anchors are used.)
function looksLikeQuestion(text) {
  return /\?|юу|(^|\s)(уу|үү|yu|uu)(?=$|[\s?!.,])/i.test(text || "");
}

// Pulls a day count out of text, ignoring "2GB"-style numbers.
function extractDays(text) {
  const cleaned = (text || "").toLowerCase().replace(/\d+([.,]\d+)?\s*(gb|гб)/g, "");
  const m = cleaned.match(/\d+/);
  if (!m) return null;
  const n = parseInt(m[0], 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function matchDestination(text) {
  const t = (text || "").trim().toLowerCase();
  if (!t) return null;

  // 1) Exact match (works for short codes like "kr", "us", "cn").
  for (const [destination, triggers] of Object.entries(DESTINATION_TRIGGERS)) {
    if (triggers.includes(t)) return destination;
  }

  // 2) Match inside a longer sentence, e.g. "Beijing руу явна" or "i go to china".
  //    Only triggers with 4+ characters are used here, so short codes
  //    ("us", "de", "id") can't match by accident inside other words.
  for (const [destination, triggers] of Object.entries(DESTINATION_TRIGGERS)) {
    if (triggers.some((k) => k.length >= 4 && t.includes(k))) return destination;
  }

  return null;
}

// Asks the customer which country they're travelling to.
// Popular countries shown as quick buttons (keys must match DISPLAY_NAMES).
const COUNTRY_BUTTONS = ["China mainland", "Japan", "South Korea", "Thailand", "Vietnam"];

async function askCountry(senderId) {
  await msg.sendQuickReplies(
    senderId,
    `Та аль улс руу явах вэ? 🌍\nДоороос сонгоно уу, эсвэл улсын нэрийг бичнэ үү.`,
    COUNTRY_BUTTONS.map((d) => ({
      title: DISPLAY_NAMES[d],
      payload: `COUNTRY|${d}`,
    }))
  );
}

// Small buttons shown under the "Хэрхэн төлөх вэ?" message (separate from the
// QPAY / bank buttons): go back to the plan list, or restart from the beginning.
async function sendNavButtons(senderId) {
  await msg.sendQuickReplies(senderId, "Буцах уу?", [
    { title: "⬅️ Буцах", payload: "BACK_TO_PLANS" },
    { title: "🔄 Дахин эхлэх", payload: "RESTART_ESIM" },
  ]);
}

// --- MAIN MENU (three buttons) ---
// Shown when a customer messages and the bot doesn't recognize the text.
// Quick-reply titles must stay under 20 characters.
async function sendMainMenu(senderId, text) {
  await msg.sendQuickReplies(
    senderId,
    text || "Сайн байна уу! 📲 Монголчуудын аяллын сонголт Beez Travel eSIM-д тавтай морил. ✅ Та сонголтоо хийнэ үү:",
    [
      { title: "🛒 Шинэ eSIM авах", payload: "BUY_NEW" },
      { title: "📶 Үлдэгдэл шалгах", payload: "CHECK_BALANCE" },
      { title: "📲 Суулгах заавар", payload: "INSTALL_GUIDE" },
    ]
  );
}

// --- eSIM INSTALL GUIDE (iPhone / Android) ---
// Main menu button "📲 Суулгах заавар", or the customer writes "суулгах заавар", "заавар",
// "how to install" ... Matched as a substring.
const INSTALL_TRIGGERS = [
  "суулгах заавар", "суулгах", "заавар", "яаж суулгах", "хэрхэн суулгах", "яаж суулгана",
  "install", "how to install", "setup guide", "instruction",
  "suulgah", "zaavar", "yaj suulgah", "hereg suulgah",
];

function isInstallMessage(text) {
  const t = (text || "").toLowerCase().trim();
  if (!t || t.length > 120) return false;
  return INSTALL_TRIGGERS.some((k) => t.includes(k));
}

async function sendInstallStart(senderId) {
  await msg.sendQuickReplies(
    senderId,
    "📲 eSIM суулгах заавар. Утасныхаа төрлийг сонгоно уу:",
    [
      { title: "📱 iPhone", payload: "INSTALL_IOS" },
      { title: "🤖 Android", payload: "INSTALL_ANDROID" },
    ]
  );
}

// Optional step-by-step pictures. Upload the image to your WordPress media library and put its
// full https:// address in the Railway variables INSTALL_IMG_IOS / INSTALL_IMG_ANDROID.
// Leave a variable empty and no picture is sent.
async function sendInstallImage(senderId, platform) {
  const url = platform === "IOS" ? process.env.INSTALL_IMG_IOS : process.env.INSTALL_IMG_ANDROID;
  if (!url) return;
  try {
    await msg.sendImage(senderId, url);
  } catch (e) {
    console.error("[install] image failed:", e.response?.data || e.message);
  }
}

async function sendInstallSteps(senderId, platform) {
  if (platform === "IOS") {
    await msg.sendText(
      senderId,
      "📱 iPhone дээр eSIM суулгах\n\n" +
        "✅ Эхлээд шалгах зүйл:\n" +
        "• iPhone XS болон түүнээс шинэ, iOS 16 буюу түүнээс дээш\n" +
        "• Утас оператороос түгжигдээгүй (unlocked)\n" +
        "• Интернэтэд (Wi-Fi) холбогдсон\n\n" +
        "1️⃣ Settings → Cellular (Mobile Data) → Add eSIM → Use QR Code\n\n" +
        "2️⃣ Захиалгын QR кодыг уншуулна. QR-г өөр дэлгэц (компьютер, таблет) дээр нээж уншуулна. Хэрэв QR нэг утсан дээрээ байвал имэйл/хуудас дээрх «📱 iPhone дээр суулгах» товчийг дарна.\n\n" +
        "3️⃣ «Activate eSIM» дэлгэц дээр Continue дарна. «Cellular Plan Labels» дээр eSIM-даа нэр өгнө (жишээ нь: eSIM эсвэл Travel), Continue → Done.\n\n" +
        "4️⃣ Default Line-д Монгол SIM-ээ (Primary) үлдээнэ. Cellular Data-д eSIM-ээ сонгоно.\n\n" +
        "⏳ Суулгахад 1–2 минут шаардлагатай."
    );
    await sendInstallImage(senderId, "IOS");
    await msg.sendText(
      senderId,
      "🌍 Улсдаа очоод:\n\n" +
        "1️⃣ Settings → Cellular → eSIM-ээ сонгож «Turn On This Line» асаана.\n" +
        "2️⃣ Cellular Data → eSIM-ээ сонгоно.\n" +
        "3️⃣ eSIM-ийн «Data Roaming»-ийг заавал АСААНА ✅\n" +
        "4️⃣ Монгол SIM-ийн «Data Roaming»-ийг УНТРААНА (роуминг төлбөрөөс сэргийлнэ).\n\n" +
        "⚠️ QR код зөвхөн нэг удаа суулгагдана. eSIM-ээ устгаж (Delete eSIM) болохгүй — устгавал дахин суулгах боломжгүй."
    );
  } else {
    await msg.sendText(
      senderId,
      "🤖 Android дээр eSIM суулгах\n\n" +
        "✅ Эхлээд шалгах зүйл:\n" +
        "• Утас eSIM дэмждэг байх (жишээ нь Samsung S20-с хойших, Pixel 3-с хойших)\n" +
        "• Утас оператороос түгжигдээгүй (unlocked)\n" +
        "• Интернэтэд (Wi-Fi) холбогдсон\n\n" +
        "1️⃣ Settings → Connections → SIM card manager → Add mobile plan\n\n" +
        "2️⃣ «Scan carrier QR code» сонгоно. (Pixel: Settings → Network & internet → SIMs → ➕ → «Download a SIM instead?» → Next)\n\n" +
        "3️⃣ Захиалгын QR кодыг уншуулж, Add / Confirm дарна. QR-г өөр дэлгэц дээр нээж уншуулна. Хэрэв QR нэг утсан дээрээ байвал имэйл/хуудас дээрх «🤖 Android дээр суулгах» товчийг дарна.\n\n" +
        "(Утасны брэндээс хамаарч цэсийн нэр бага зэрэг өөр байж болно.)\n\n" +
        "⏳ Суулгахад 1–2 минут шаардлагатай."
    );
    await sendInstallImage(senderId, "ANDROID");
    await msg.sendText(
      senderId,
      "🌍 Улсдаа очоод:\n\n" +
        "1️⃣ Settings → Connections → SIM card manager → eSIM-ээ АСААНА.\n" +
        "2️⃣ Mobile data-д eSIM-ээ сонгоно.\n" +
        "3️⃣ Mobile networks → «Data roaming»-ийг заавал АСААНА ✅\n" +
        "4️⃣ Монгол SIM-ийн «Data roaming»-ийг УНТРААНА (роуминг төлбөрөөс сэргийлнэ).\n\n" +
        "⚠️ QR код зөвхөн нэг удаа суулгагдана. eSIM-ээ устгаж (Remove / Delete) болохгүй — устгавал дахин суулгах боломжгүй."
    );
  }

  await msg.sendQuickReplies(senderId, "Өөр юугаар туслах уу?", [
    { title: "🛒 Шинэ eSIM авах", payload: "BUY_NEW" },
    { title: "📶 Үлдэгдэл шалгах", payload: "CHECK_BALANCE" },
    { title: "🛠 Дата ажиллахгүй", payload: "TROUBLE_START" },
  ]);
}

// --- "MY DATA ISN'T WORKING" TROUBLESHOOTING ---
// Customer writes something like "дата ажиллахгүй" / "no internet" → the bot
// walks them through the usual fixes (eSIM line on, Data Roaming on, ...).
// Matched as a substring, so longer sentences work too.
const TROUBLE_TRIGGERS = [
  "ажиллахгүй", "ажиллахгүй байна", "ажиллахгүй юм",
  "интернет байхгүй", "интернэт байхгүй", "интернет орохгүй", "интернэт орохгүй",
  "интернет алга", "интернэт алга", "дата алга", "дата орохгүй", "дата ордоггүй",
  "холбогдохгүй", "холбогдсонгүй", "сүлжээ байхгүй", "сүлжээ алга", "сүлжээ олдохгүй",
  "сүлжээ орохгүй", "сүлжээ барихгүй", "дата дууссан гэж", "ажиллаагүй",
  "not working", "not work", "doesn't work", "doesnt work", "didn't work", "didnt work",
  "isn't working", "isnt working", "no internet", "no service", "no signal", "no data",
  "can't connect", "cant connect", "cannot connect", "no connection",
  "ajillahgui", "ajillahgvi", "ajillahgu", "internet orohgui", "internet baihgui",
  "data orohgui", "data baihgui", "holbogdohgui", "holbogdsongui", "suljee baihgui",
];

// Words that mean the problem is about paying, not about the eSIM itself.
const TROUBLE_EXCLUDE = ["төлбөр", "tulbur", "tolbor", "qpay", "payment", "invoice", "нэхэмжлэх", "шилжүүлэг"];

function isTroubleMessage(text) {
  const t = (text || "").toLowerCase().replace(/[’`]/g, "'").trim();
  if (!t || t.length > 300) return false;
  if (TROUBLE_EXCLUDE.some((k) => t.includes(k))) return false;
  return TROUBLE_TRIGGERS.some((k) => t.includes(k));
}

async function sendTroubleStart(senderId) {
  await msg.sendQuickReplies(
    senderId,
    "Уучлаарай, дата ажиллахгүй байгаад харамсаж байна 😔 Хамтдаа шалгацгаая.\n\nЭхлээд утасныхаа төрлийг сонгоно уу:",
    [
      { title: "📱 iPhone", payload: "TROUBLE_IOS" },
      { title: "🤖 Android", payload: "TROUBLE_ANDROID" },
    ]
  );
}

async function sendTroubleSteps(senderId, platform) {
  if (platform === "IOS") {
    await msg.sendText(
      senderId,
      "📱 iPhone дээр дараах дарааллаар шалгана уу:\n\n" +
        "1️⃣ Settings → Cellular (Mobile Data) → eSIM-ээ сонгоод \"Turn On This Line\" АСААСАН эсэхийг шалгана.\n\n" +
        "2️⃣ Settings → Cellular → Cellular Data → eSIM-ээ сонгоно (Монгол SIM биш).\n\n" +
        "3️⃣ eSIM-ийнхээ хэсэгт орж \"Data Roaming\"-ийг заавал АСААНА ✅ (энэ нь хамгийн түгээмэл шалтгаан).\n\n" +
        "4️⃣ Монгол SIM-ийнхээ \"Data Roaming\"-ийг УНТРААВАЛ роуминг төлбөрөөс сэргийлнэ.\n\n" +
        "5️⃣ eSIM → Network Selection → \"Automatic\" асаалттай эсэхийг шалгана.\n\n" +
        "6️⃣ Airplane mode-ыг асаагаад 15 секундын дараа унтрааж, болохгүй бол утсаа restart хийнэ."
    );
  } else {
    await msg.sendText(
      senderId,
      "🤖 Android дээр дараах дарааллаар шалгана уу:\n\n" +
        "1️⃣ Settings → Connections (Network & internet) → SIM manager (SIMs) → eSIM-ээ АСААНА.\n\n" +
        "2️⃣ Mobile data-д eSIM-ээ сонгоно (Монгол SIM биш).\n\n" +
        "3️⃣ Settings → Connections → Mobile networks → \"Data roaming\"-ийг заавал АСААНА ✅ (Pixel: Network & internet → SIMs → eSIM → Roaming). Энэ нь хамгийн түгээмэл шалтгаан.\n\n" +
        "4️⃣ Монгол SIM-ийнхээ \"Data roaming\"-ийг УНТРААВАЛ роуминг төлбөрөөс сэргийлнэ.\n\n" +
        "5️⃣ Mobile networks → Network operators → \"Select automatically\" асаалттай эсэхийг шалгана.\n\n" +
        "6️⃣ Airplane mode-ыг асаагаад 15 секундын дараа унтрааж, болохгүй бол утсаа restart хийнэ."
    );
  }

  await msg.sendText(
    senderId,
    "ℹ️ Бас шалгах зүйлс:\n\n" +
      "• eSIM нь та тухайн улсад очсон үед тэндхийн сүлжээнд холбогдоно. Монголд байхад дата ордоггүй.\n" +
      "• Дата дууссан эсэхийг \"Үлдэгдэл шалгах\" товчоор харна уу.\n" +
      "• \"/өдөр\" багц: өдрийн дата дууссан бол холболт тасрахгүй ч хурд 384 Kbps орчим болж маш удаан байна.\n" +
      "• Хятадад VPN-гүй бол Google, Facebook, Instagram, WhatsApp зэрэг апп ихэнхдээ нээгдэхгүй.\n" +
      "• Сүлжээ барьсны дараа 1–3 минут хүлээж үзээрэй."
  );

  await msg.sendQuickReplies(senderId, "Асуудал шийдэгдсэн үү?", [
    { title: "✅ Шийдэгдлээ", payload: "TROUBLE_FIXED" },
    { title: "❌ Ажиллахгүй байна", payload: "TROUBLE_STILL" },
    { title: "📶 Үлдэгдэл шалгах", payload: "CHECK_BALANCE" },
  ]);
}

// Returns true if this message was handled by the purchase flow — caller
// should skip the generic menu fallback in that case.
async function handleMessage(senderId, text, payload) {
  const convo = await db.getConversation(senderId);
  const state = convo?.state || "IDLE";

  // Global restart — works no matter what step the customer is stuck on.
  const t = (text || "").trim().toLowerCase();
  if (t === "дахин эхлэх" || payload === "RESTART_ESIM") {
    await db.upsertConversation(senderId, {
      state: "IDLE",
      destination: null,
      duration_days: null,
      plan_id: null,
      invoice_id: null,
      invoice_number: null,
      order_no: null,
      iccid: null,
      ...CLEAR_DAILY,
    });
    const destinations = Object.values(DISPLAY_NAMES).join(", ");
    await msg.sendText(
      senderId,
      `Дахин эхэллээ 🔄 Аль улс руу явахаа сонгоно уу: ${destinations}`
    );
    return true;
  }

  // "⬅️ Буцах": show the plan list again for the same country and days.
  if (payload === "BACK_TO_PLANS") {
    if (convo?.destination && Number(convo.daily_days) > 0) {
      return handleDaysReply(senderId, convo, String(convo.daily_days));
    }
    await db.upsertConversation(senderId, { state: "AWAITING_COUNTRY" });
    await askCountry(senderId);
    return true;
  }

  // Greeting / menu words always bring up the buttons and clear any stuck step.
  if (isGreeting(text)) {
    await db.upsertConversation(senderId, { state: "IDLE" });
    await sendMainMenu(senderId);
    return true;
  }

  // Main menu button: buy a new eSIM
  if (payload === "BUY_NEW") {
    await db.upsertConversation(senderId, { state: "AWAITING_COUNTRY" });
    await askCountry(senderId);
    return true;
  }

  // Country quick button. Works the same as typing the country name.
  if (payload && payload.startsWith("COUNTRY|")) {
    const dest = payload.split("|")[1];
    if (!DISPLAY_NAMES[dest]) {
      await askCountry(senderId);
      return true;
    }
    // Came from "хязгааргүй" without a country: continue the unlimited flow.
    if (state === "AWAITING_COUNTRY_UNLIMITED") {
      return startUnlimited(senderId, dest, null);
    }
    await db.upsertConversation(senderId, { state: "AWAITING_DAYS", destination: dest, ...CLEAR_DAILY });
    await msg.sendText(
      senderId,
      `${DISPLAY_NAMES[dest]} руу хэдэн хоног явах вэ? Тоогоор бичнэ үү (жишээ нь: 7)`
    );
    return true;
  }

  // Main menu button: check balance / top up
  if (payload === "CHECK_BALANCE") {
    await db.upsertConversation(senderId, { state: "AWAITING_USAGE_ORDER" });
    await msg.sendText(
      senderId,
      "Захиалгын дугаараа бичнэ үү (жишээ нь: B2602*********)"
    );
    return true;
  }

  if (payload && payload.startsWith("PAY_QPAY|")) {
    return handlePayQpay(senderId, Number(payload.split("|")[1]));
  }

  if (payload && payload.startsWith("PAY_BANK|")) {
    return handlePayBank(senderId, Number(payload.split("|")[1]));
  }

  if (payload && payload.startsWith("PLAN|")) {
    return handlePlanChosen(senderId, Number(payload.split("|")[1]));
  }

  // Daily plans (2 GB/day, 5 GB/day): chosen plan, then how to pay.
  if (payload && payload.startsWith("DAILY|")) {
    return handleDailyChosen(senderId, payload);
  }

  if (payload === "PAYD_QPAY") {
    return handlePayQpayDaily(senderId);
  }

  if (payload === "PAYD_BANK") {
    return handlePayBankDaily(senderId);
  }

  if (payload && payload.startsWith("TOPUPQPAY|")) {
    return handleTopupQpay(senderId, payload);
  }

  if (payload && payload.startsWith("TOPUPBANK|")) {
    return handleTopupBank(senderId, payload);
  }

  if (payload && payload.startsWith("TOPUPPLAN|")) {
    return handleTopupPlanChosen(senderId, payload);
  }

  if (payload === "TOPUP_YES") {
    return handleTopupYes(senderId, convo);
  }

  if (payload === "TOPUP_NO") {
    await db.upsertConversation(senderId, { state: "IDLE" });
    await msg.sendText(senderId, "Ойлголоо 👍 Өөр асуух зүйл байвал бичээрэй.");
    return true;
  }

  // Troubleshooting: "my data isn't working" (checked before destination
  // matching so "china data not working" gets help, not a plan list).
  if (payload === "INSTALL_GUIDE") {
    await sendInstallStart(senderId);
    return true;
  }

  if (payload === "INSTALL_IOS") {
    await sendInstallSteps(senderId, "IOS");
    return true;
  }

  if (payload === "INSTALL_ANDROID") {
    await sendInstallSteps(senderId, "ANDROID");
    return true;
  }

  if (payload === "TROUBLE_START") {
    await sendTroubleStart(senderId);
    return true;
  }

  if (payload === "TROUBLE_IOS") {
    await sendTroubleSteps(senderId, "IOS");
    return true;
  }

  if (payload === "TROUBLE_ANDROID") {
    await sendTroubleSteps(senderId, "ANDROID");
    return true;
  }

  if (payload === "TROUBLE_FIXED") {
    await msg.sendText(senderId, "Баяртай 🎉 Аяллаа сайхан өнгөрүүлээрэй! Өөр асуух зүйл байвал бичээрэй 🐝");
    return true;
  }

  if (payload === "TROUBLE_STILL") {
    await msg.sendText(
      senderId,
      "Ойлголоо 🙏 Бид шалгаад тусалъя. Энэ чатад эсвэл hello@beez.mn хаяг руу дараах мэдээллийг илгээнэ үү:\n\n" +
        "• Захиалгын дугаар (B26…) эсвэл ICCID\n" +
        "• Утасны загвар (жишээ нь: iPhone 15, Samsung S24)\n" +
        "• Одоо байгаа улс, хот\n" +
        "• Дэлгэцийн зураг (Cellular / Mobile network хэсэг)"
    );
    return true;
  }

  if (isTroubleMessage(text)) {
    await sendTroubleStart(senderId);
    return true;
  }

  if (isInstallMessage(text)) {
    await sendInstallStart(senderId);
    return true;
  }

  // "хязгааргүй" → automatically choose the unlimited 2 GB/day plan.
  // Uses the country / days from the message, or the ones already remembered.
  if (isUnlimitedMessage(text)) {
    const dest = matchDestination(text) || convo?.destination || null;
    const days =
      extractDays(text) ||
      (dest && dest === convo?.destination ? convo?.daily_days : null) ||
      null;
    return startUnlimited(senderId, dest, days, { isQuestion: looksLikeQuestion(text) });
  }

  // Customer is answering our follow-up questions in the unlimited flow.
  if (state === "AWAITING_COUNTRY_UNLIMITED") {
    const dest = matchDestination(text);
    if (dest) return startUnlimited(senderId, dest, extractDays(text));
    await msg.sendText(
      senderId,
      `Уучлаарай, "${(text || "").trim()}" гэсэн улсыг олсонгүй 😕 Хот бичсэн бол улсынх нь нэрийг бичээрэй.`
    );
    await askCountry(senderId);
    return true;
  }

  if (state === "AWAITING_DAYS_UNLIMITED" && !matchDestination(text)) {
    const days = extractDays(text);
    if (days) return startUnlimited(senderId, convo.destination, days);
    await msg.sendText(senderId, "Хоногийн тоог зөвхөн тоогоор бичнэ үү, жишээ нь: 7");
    return true;
  }

  // Recognized trigger words always interrupt whatever step the customer is
  // currently on — e.g. typing "хятад" while the bot is waiting for an order
  // number should switch to buying a plan, not get swallowed as an invalid
  // order number. Only truly free-text input (order numbers, day counts, GB
  // picks) falls through to the state-specific handlers below.
  const destination = matchDestination(text);
  if (destination) {
    await db.upsertConversation(senderId, { state: "AWAITING_DAYS", destination, ...CLEAR_DAILY });
    await msg.sendText(
      senderId,
      `${DISPLAY_NAMES[destination]} руу хэдэн хоног явах вэ? Тоогоор бичнэ үү (жишээ нь: 7)`
    );
    return true;
  }

  if (USAGE_TRIGGERS.includes(t)) {
    await db.upsertConversation(senderId, { state: "AWAITING_USAGE_ORDER" });
    await msg.sendText(
      senderId,
      "Захиалгын дугаараа бичнэ үү (жишээ нь: B2602*********)"
    );
    return true;
  }

  if (state === "AWAITING_COUNTRY") {
    await msg.sendText(
      senderId,
      `Уучлаарай, "${(text || "").trim()}" гэсэн улсыг олсонгүй 😕 Хот бичсэн бол улсынх нь нэрийг бичээрэй.`
    );
    await askCountry(senderId);
    return true;
  }

  if (state === "AWAITING_USAGE_ORDER") {
    return handleUsageOrderReply(senderId, text);
  }

  if (state === "AWAITING_DAYS") {
    return handleDaysReply(senderId, convo, text);
  }

  if (state === "AWAITING_PLAN") {
    return handlePlanTextReply(senderId, convo, text);
  }

  return false; // not part of this flow
}

// --- PLAN BUTTONS (normal plans + daily plans) ---
// Quick-reply titles must stay under 20 characters and Messenger allows at
// most 13 quick replies. Daily buttons look like "2GB/өдөр 44,000₮".
const MAX_QUICK_REPLIES = 13;

// Daily "unlimited" plans (2 GB/day, 5 GB/day) are ON. To switch them off without a code change,
// set the Railway variable DAILY_ENABLED=false.
const DAILY_ENABLED = process.env.DAILY_ENABLED !== "false";

// Customer-facing names. The buttons show NO price: the total is calculated only after the
// customer taps one. (Quick-reply titles are limited to 20 characters, so the button is short
// and the full name is written in the message text.)
const DAILY_LABELS = {
  2: { full: "Хязгааргүй дата /өдөрт 2 GB/", button: "♾ Хязгааргүй 2GB" },
  5: { full: "Хязгааргүй дата /5 GB өдөрт/", button: "♾ Хязгааргүй 5GB" },
};
// Which daily sizes are sold in the bot. 5 GB/day is switched off (not advertised).
// To sell it again, change to [2, 5].
const DAILY_OFFERED_GB = [2];

function dailyLabel(gb) {
  return DAILY_LABELS[Number(gb)] || { full: `Хязгааргүй дата /өдөрт ${gb} GB/`, button: `♾ Хязгааргүй ${gb}GB` };
}

function dailyPlansFor(destination, days) {
  if (!DAILY_ENABLED) return [];
  if (!days || days > esimaccess.DAILY_MAX_DAYS) return [];
  return esimaccess.getDailyPlans(destination).filter((d) => DAILY_OFFERED_GB.includes(Number(d.gb)));
}

function buildPlanButtons(plans, destination, days) {
  const daily = dailyPlansFor(destination, days);
  const normal = plans
    .slice(0, MAX_QUICK_REPLIES - daily.length)
    .map((p) => ({
      title: `${p.gb} GB - ${Number(p.price_mnt).toLocaleString()}₮`,
      payload: `PLAN|${p.id}`,
    }));
  const dailyButtons = daily.map((d) => ({
    title: dailyButtonTitle(d),
    payload: `DAILY|${d.code}|${days}`,
  }));
  return normal.concat(dailyButtons);
}

// Messenger quick-reply titles are limited to 20 characters, so the ideal
// "Хязгааргүй 2GB ₮8,000 өдөр" (26 chars) cannot fit. This picks the longest
// version that fits, and never cuts a price in the middle.
function dailyButtonTitle(d) {
  const p = Number(d.perDayMnt).toLocaleString("en-US");
  const options = [
    `Хязгааргүй ${d.gb}GB ₮${p} өдөр`,
    `Хязгааргүй ${d.gb}GB ₮${p}`,
    `Хязгааргүй ${d.gb}GB₮${p}`,
    `♾ ${d.gb}GB ₮${p}/өдөр`,
  ];
  return options.find((o) => o.length <= 20) || options[options.length - 1].slice(0, 20);
}

// The prompt stays on its own — the price is shown on the button itself.
function planPrompt(intro) {
  return intro;
}

// --- UNLIMITED SHORTCUT ---
// Automatically picks "Хязгааргүй дата 2 GB/өдөр" once country + days are known.
// Asks only for what's still missing. Uses temporary states so no DB change is needed.
// When the customer asked it as a question ("Хязгааргүй байгаа юу?"), it first
// answers "Тийм, байгаа" — but only if the plan really exists for that country.
async function startUnlimited(senderId, destination, days, { isQuestion = false } = {}) {
  const confirm = async () => {
    if (isQuestion) await msg.sendText(senderId, "Тийм, байгаа ✅ Хязгааргүй дата /өдөрт 2 GB/ багц байгаа.");
  };

  if (!destination) {
    await confirm();
    await db.upsertConversation(senderId, { state: "AWAITING_COUNTRY_UNLIMITED", ...CLEAR_DAILY });
    await askCountry(senderId);
    return true;
  }

  const plan = dailyPlansFor(destination, 1).find((d) => Number(d.gb) === 2);
  if (!plan) {
    // No confirmation here: this country has no unlimited plan.
    await db.upsertConversation(senderId, { state: "AWAITING_DAYS", destination, ...CLEAR_DAILY });
    await msg.sendText(
      senderId,
      `Уучлаарай, ${DISPLAY_NAMES[destination] || destination} чиглэлд хязгааргүй багц байхгүй байна. ` +
        `Хэдэн хоног явах вэ? Тоогоор бичнэ үү (жишээ нь: 7)`
    );
    return true;
  }

  if (!days) {
    await confirm();
    await db.upsertConversation(senderId, { state: "AWAITING_DAYS_UNLIMITED", destination, ...CLEAR_DAILY });
    await msg.sendText(
      senderId,
      `${DISPLAY_NAMES[destination]} руу хэдэн хоног явах вэ? Тоогоор бичнэ үү (жишээ нь: 7)`
    );
    return true;
  }

  if (days > esimaccess.DAILY_MAX_DAYS) {
    await msg.sendText(senderId, `Хязгааргүй багц дээд тал нь ${esimaccess.DAILY_MAX_DAYS} хоног байна. Хоногийн тоог багасгаж бичнэ үү.`);
    return true;
  }

  await confirm();
  // Same path as tapping the "♾ Хязгааргүй 2GB" button.
  return handleDailyChosen(senderId, `DAILY|${plan.code}|${days}`);
}

async function handleDaysReply(senderId, convo, text) {
  const days = parseInt((text || "").trim(), 10);
  if (!Number.isInteger(days) || days <= 0) {
    await msg.sendText(senderId, "Хоногийн тоог зөвхөн тоогоор бичнэ үү, жишээ нь: 7");
    return true;
  }

  const available = await db.getAvailableDurations(convo.destination);
  const dailyAvailable = dailyPlansFor(convo.destination, days).length > 0;
  if (available.length === 0 && !dailyAvailable) {
    await msg.sendText(senderId, "Уучлаарай, энэ чиглэлд одоогоор багц алга байна.");
    return true;
  }

  let plans = [];
  let matchedDuration = null;

  if (available.length > 0) {
    if (days <= 2) {
      // For short trips, query all durations and filter to 3/5/10 GB options only.
      // This lets short-trip customers see lightweight plans even though the DB
      // stores them under longer duration tiers (e.g. 7-day bucket).
      const SHORT_TRIP_GB = [1, 3, 5, 10];
      const allPlans = (
        await Promise.all(
          available.map((d) => db.getPlansForCountryAndDuration(convo.destination, d))
        )
      ).flat();

      // Deduplicate by GB size — keep the cheapest plan per GB tier.
      const byGb = new Map();
      for (const p of allPlans) {
        const gb = Number(p.gb);
        if (!SHORT_TRIP_GB.includes(gb)) continue;
        if (!byGb.has(gb) || Number(p.price_mnt) < Number(byGb.get(gb).price_mnt)) {
          byGb.set(gb, p);
        }
      }

      plans = SHORT_TRIP_GB.map((gb) => byGb.get(gb)).filter(Boolean);

      if (plans.length === 0) {
        // Fall back to smallest duration if none of 3/5/10 GB exist for this destination.
        matchedDuration = available[0];
        plans = await db.getPlansForCountryAndDuration(convo.destination, matchedDuration);
      } else {
        // Use the duration of the first matched plan so AWAITING_PLAN state is consistent.
        matchedDuration = plans[0].duration_days;
      }
    } else {
      // >2 days: target 30-day tier, or largest available.
      const preferredUpsell = available.includes(30)
        ? 30
        : available[available.length - 1];
      matchedDuration = preferredUpsell;
      plans = await db.getPlansForCountryAndDuration(convo.destination, matchedDuration);
    }
  }

  // Remember the typed days (daily plans are priced by them, and normal plans
  // show them in the payment message) and clear any old daily choice.
  await db.upsertConversation(senderId, {
    state: "AWAITING_PLAN",
    duration_days: matchedDuration,
    daily_code: null,
    daily_days: days,
    daily_price_mnt: null,
  });
  await msg.sendQuickReplies(
    senderId,
    planPrompt("Дата хэмжээгээ сонгоно уу:", convo.destination, days),
    buildPlanButtons(plans, convo.destination, days)
  );
  return true;
}

// Customer sometimes types a number ("10") instead of tapping a quick-reply
// button. Match it against the GB options we just showed them for their
// destination + duration, and proceed exactly as if they'd tapped it.
async function handlePlanTextReply(senderId, convo, text) {
  const typedGb = parseFloat((text || "").replace(",", ".").match(/[\d.]+/)?.[0] || "");
  const plans = convo.duration_days
    ? await db.getPlansForCountryAndDuration(convo.destination, convo.duration_days)
    : [];

  if (!Number.isNaN(typedGb)) {
    const match = plans.find((p) => Number(p.gb) === typedGb);
    if (match) {
      return handlePlanChosen(senderId, match.id);
    }
  }

  // No match — remind them to tap a button instead of guessing silently.
  await msg.sendQuickReplies(
    senderId,
    planPrompt("Уучлаарай, дээрх сонголтуудаас сонгоно уу:", convo.destination, convo.daily_days),
    buildPlanButtons(plans, convo.destination, convo.daily_days)
  );
  return true;
}

// Days the customer typed (e.g. 15). Falls back to the plan's own duration.
async function shownDays(senderId, plan) {
  const convo = await db.getConversation(senderId);
  const d = Number(convo?.daily_days);
  return Number.isInteger(d) && d > 0 ? d : plan.duration_days;
}

async function handlePlanChosen(senderId, planId) {
  const plan = await db.getPlanById(planId);
  if (!plan) {
    await msg.sendText(senderId, "Уучлаарай, энэ багц олдсонгүй. Дахин оролдоно уу.");
    return true;
  }

  const days = await shownDays(senderId, plan);

  // No invoice and no order code yet — they are created only for the payment
  // method the customer actually chooses. daily_days is kept so later
  // messages can show the days the customer typed.
  await db.upsertConversation(senderId, {
    state: "AWAITING_PAYMENT",
    plan_id: plan.id,
    invoice_id: null,
    invoice_number: null,
    daily_code: null,
    daily_price_mnt: null,
  });

  await msg.sendButtons(
    senderId,
    `${plan.gb} GB / ${days} хоног — ${Number(plan.price_mnt).toLocaleString()}₮. Төлбөрийн хэлбэрээ сонгоно уу. 💳 Төлбөр баталгаажмагц таны чат руу еСИМ суулгах QR болон линк очих болно. Асуух зүйл байвал ☎️ +976 99059967 дугаарт холбогдоорой.`,
    [
      { title: "QPAY төлөх", payload: `PAY_QPAY|${plan.id}` },
      { title: "Дансаар шилжүүлэх", payload: `PAY_BANK|${plan.id}` },
    ]
  );
  await sendNavButtons(senderId);
  return true;
}

// Customer chose QPAY: create the byl invoice now and send the payment link.
async function handlePayQpay(senderId, planId) {
  const plan = await db.getPlanById(planId);
  if (!plan) {
    await msg.sendText(senderId, "Уучлаарай, энэ багц олдсонгүй. Дахин оролдоно уу.");
    return true;
  }

  const days = await shownDays(senderId, plan);

  const invoice = await byl.createInvoice(
    plan.price_mnt,
    `Beez eSIM ${DISPLAY_NAMES[plan.destination] || plan.destination} ${plan.gb}GB / ${days} хоног`
  );

  await db.upsertConversation(senderId, {
    state: "AWAITING_PAYMENT",
    plan_id: plan.id,
    invoice_id: String(invoice.id),
    invoice_number: invoice.number,
    daily_code: null,
    daily_price_mnt: null,
  });

  await msg.sendButton(
    senderId,
    `${plan.gb} GB / ${days} хоног — ${Number(plan.price_mnt).toLocaleString()}₮. Төлбөрөө төлж есимээ шууд аваарай:`,
    invoice.url,
    "Банкны апп нээх"
  );

  await msg.sendText(
    senderId,
    `Хэрэв дээрх товч ажиллахгүй бол энэ холбоос дээр удаан дараад "Нээх Safari-аар" сонголтыг хийнэ үү:\n${invoice.url}`
  );

  // Bottom button: for customers whose QPAY did not work.
  await msg.sendQuickReplies(senderId, "Дансаар шилжүүлэх үү?", [
    { title: "Дансаар шилжүүлэх", payload: `PAY_BANK|${plan.id}` },
  ]);
  return true;
}

// Customer chose bank transfer: give them a unique order code for the transfer note.
async function handlePayBank(senderId, planId) {
  const plan = await db.getPlanById(planId);
  if (!plan) {
    await msg.sendText(senderId, "Уучлаарай, энэ багц олдсонгүй. Дахин оролдоно уу.");
    return true;
  }

  const bankCode = await bank.createBankOrder(senderId, plan);

  await msg.sendText(
    senderId,
    `Дансаар шилжүүлэх:\n` +
      `Банк: Худалдаа хөгжлийн банк\n` +
      `Нэр: Хулан\n` +
      `Данс: 416075929\n` +
      `IBAN: MN270004000416075929\n` +
      `Дүн: ${Number(plan.price_mnt).toLocaleString()}₮\n` +
      `Гүйлгээний утга: ${bankCode}\n\n` +
      `Гүйлгээний утга дээр ${bankCode} кодыг заавал бичнэ үү. Шилжүүлсний дараа ГҮЙЛГЭЭ АМЖИЛТТАЙ баримтын зургийг (screenshot) энд илгээнэ үү. 💳 Төлбөр баталгаажмагц еСИМ автоматаар ирнэ.`
  );
  return true;
}

// --- DAILY PLANS (2 GB/day, 5 GB/day) ---
// The price is always recomputed here from the trusted DAILY_PLANS table in
// esimaccess.js (never taken from the button text), so it cannot be tampered with.

// Customer tapped a daily-plan button: payload = DAILY|<packageCode>|<days>.
async function handleDailyChosen(senderId, payload) {
  if (!DAILY_ENABLED) {
    // An old button from an earlier chat was tapped.
    await msg.sendText(senderId, "Уучлаарай, энэ багц одоогоор байхгүй байна. «дахин эхлэх» гэж бичээд өөр багц сонгоно уу.");
    return true;
  }
  const [, code, daysStr] = payload.split("|");
  const days = parseInt(daysStr, 10);
  const daily = esimaccess.getDailyPlanByCode(code);

  if (daily && !DAILY_OFFERED_GB.includes(Number(daily.gb))) {
    // An old 5 GB button from an earlier chat.
    await msg.sendText(senderId, "Уучлаарай, энэ багц одоогоор байхгүй байна. «дахин эхлэх» гэж бичээд өөр багц сонгоно уу.");
    return true;
  }

  if (!daily || !Number.isInteger(days) || days < 1 || days > esimaccess.DAILY_MAX_DAYS) {
    await msg.sendText(senderId, "Уучлаарай, энэ багц олдсонгүй. Дахин оролдоно уу.");
    return true;
  }

  const total = esimaccess.dailyTotalMnt(daily.perDayMnt, days);

  // No invoice and no bank code yet — created only for the payment method chosen.
  await db.upsertConversation(senderId, {
    state: "AWAITING_PAYMENT",
    destination: daily.destination,
    plan_id: null,
    invoice_id: null,
    invoice_number: null,
    daily_code: daily.code,
    daily_days: days,
    daily_price_mnt: total,
  });

  await msg.sendButtons(
    senderId,
    `${DISPLAY_NAMES[daily.destination] || daily.destination} — ${dailyLabel(daily.gb).full}\n${days} хоног = ${total.toLocaleString()}₮.\n` +
      `Өдрийн дата дууссаны дараа хурд ${daily.fupKbps} Kbps болж үргэлжилнэ. Хоног анхны холболтоос эхэлнэ.\n\n` +
      `Төлбөрийн хэлбэрээ сонгоно уу. 💳 Төлбөр баталгаажмагц таны чат руу еСИМ суулгах QR болон линк очих болно. Асуух зүйл байвал ☎️ +976 99059967 дугаарт холбогдоорой.`,
    [
      { title: "QPAY төлөх", payload: "PAYD_QPAY" },
      { title: "Дансаар шилжүүлэх", payload: "PAYD_BANK" },
    ]
  );
  await sendNavButtons(senderId);
  return true;
}

// Reads the customer's remembered daily choice and recomputes the price.
// Returns { daily, days, total } or null if nothing valid is remembered.
async function getDailyOrder(senderId) {
  if (!DAILY_ENABLED) return null;
  const convo = await db.getConversation(senderId);
  if (!convo?.daily_code || !convo.daily_days) return null;
  const daily = esimaccess.getDailyPlanByCode(convo.daily_code);
  const days = Number(convo.daily_days);
  if (!daily || !Number.isInteger(days) || days < 1 || days > esimaccess.DAILY_MAX_DAYS) return null;
  return { daily, days, total: esimaccess.dailyTotalMnt(daily.perDayMnt, days) };
}

async function handlePayQpayDaily(senderId) {
  const order = await getDailyOrder(senderId);
  if (!order) {
    await msg.sendText(senderId, "Уучлаарай, багц олдсонгүй. «дахин эхлэх» гэж бичээд дахин оролдоно уу.");
    return true;
  }
  const { daily, days, total } = order;

  const invoice = await byl.createInvoice(
    total,
    `Beez eSIM ${DISPLAY_NAMES[daily.destination] || daily.destination} ${daily.gb}GB/өдөр x ${days} хоног`
  );

  await db.upsertConversation(senderId, {
    state: "AWAITING_PAYMENT",
    destination: daily.destination,
    plan_id: null,
    invoice_id: String(invoice.id),
    invoice_number: invoice.number,
    daily_code: daily.code,
    daily_days: days,
    daily_price_mnt: total,
  });

  await msg.sendButton(
    senderId,
    `${daily.gb} GB/өдөр × ${days} хоног — ${total.toLocaleString()}₮. Төлбөрөө төлж есимээ шууд аваарай. Асуух зүйл байвал ☎️ +976 99059967 дугаарт холбогдоорой.`,
    invoice.url,
    "QPAY төлөх"
  );

  await msg.sendText(
    senderId,
    `Хэрэв дээрх товч ажиллахгүй бол энэ холбоос дээр удаан дараад "Нээх Safari-аар" сонголтыг хийнэ үү:\n${invoice.url}`
  );

  // Bottom button: for customers whose QPAY did not work.
  await msg.sendQuickReplies(senderId, "Дансаар шилжүүлэх үү?", [
    { title: "Дансаар шилжүүлэх", payload: "PAYD_BANK" },
  ]);
  return true;
}

async function handlePayBankDaily(senderId) {
  const order = await getDailyOrder(senderId);
  if (!order) {
    await msg.sendText(senderId, "Уучлаарай, багц олдсонгүй. «дахин эхлэх» гэж бичээд дахин оролдоно уу.");
    return true;
  }
  const { daily, days, total } = order;

  const bankCode = await bank.createBankDailyOrder(senderId, {
    amountMnt: total,
    code: daily.code,
    days,
    gb: daily.gb,
    destination: daily.destination,
  });

  await msg.sendText(
    senderId,
    `Дансаар шилжүүлэх (${daily.gb} GB/өдөр × ${days} хоног):\n` +
      `Банк: Худалдаа хөгжлийн банк\n` +
      `Нэр: Хулан\n` +
      `Данс: 416075929\n` +
      `IBAN: MN270004000416075929\n` +
      `Дүн: ${total.toLocaleString()}₮\n` +
      `Гүйлгээний утга: ${bankCode}\n\n` +
      `Гүйлгээний утга дээр ${bankCode} кодыг заавал бичнэ үү. Шилжүүлсний дараа ГҮЙЛГЭЭ АМЖИЛТТАЙ баримтын зургийг (screenshot) энд илгээнэ үү. Төлбөр баталгаажмагц еСИМ автоматаар ирнэ.`
  );
  return true;
}

// --- USAGE CHECK + TOP-UP FLOW ---

async function handleUsageOrderReply(senderId, text) {
  const orderNo = (text || "").replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]\d{8,}$/.test(orderNo)) {
    await sendMainMenu(
      senderId,
      "Захиалгын дугаар таарсангүй 😕 Дугаараа дахин бичнэ үү (жишээ нь: B26020700440027), эсвэл доороос сонгоно уу:"
    );
    return true;
  }

  const esim = await esimaccess.queryEsimByOrderNo(orderNo);
  if (!esim) {
    await msg.sendText(
      senderId,
      "Олдсонгүй 😕 Захиалгын дугаараа шалгаад дахин илгээнэ үү, эсвэл түр хүлээгээд дахин оролдоно уу."
    );
    return true;
  }

  const iccid = esim.iccid || "";
  const expiredTime = esim.expiredTime || "—";
  const totalVolume = Number(esim.totalVolume || 0);
  const usedVolume = Number(esim.orderUsage || 0);
  const remaining = Math.max(0, totalVolume - usedVolume);

  const usageText = totalVolume
    ? `${esimaccess.formatBytes(usedVolume)} хэрэглэсэн / ${esimaccess.formatBytes(totalVolume)} нийт`
    : "—";
  const remainText = totalVolume ? esimaccess.formatBytes(remaining) : "—";

  await db.upsertConversation(senderId, {
    state: "AWAITING_TOPUP_CHOICE",
    order_no: orderNo,
    iccid,
  });

  await msg.sendText(
    senderId,
    `📶 Захиалга: ${orderNo}
Дуусах хугацаа: ${expiredTime}
Хэрэглээ: ${usageText}
Үлдэгдэл: ${remainText}`
  );

  await msg.sendQuickReplies(senderId, "Дата нэмэх үү?", [
    { title: "Тийм", payload: "TOPUP_YES" },
    { title: "Үгүй", payload: "TOPUP_NO" },
  ]);
  return true;
}

async function handleTopupYes(senderId, convo) {
  if (!convo?.iccid) {
    await msg.sendText(senderId, "Уучлаарай, захиалгын мэдээлэл дутуу байна. Захиалгын дугаараа дахин илгээнэ үү.");
    return true;
  }

  let packages;
  try {
    packages = await esimaccess.listTopupPackages(convo.iccid);
  } catch (err) {
    console.error("listTopupPackages error:", err.message);
    await msg.sendText(senderId, "Уучлаарай, дата нэмэх сонголт татахад алдаа гарлаа. Дахин оролдоно уу.");
    return true;
  }

  if (!packages.length) {
    await msg.sendText(
      senderId,
      "Уучлаарай, энэ eSIM-д одоогоор дата нэмэх боломжгүй байна. Манай тусламжийн багтай холбогдоно уу."
    );
    return true;
  }

  await db.upsertConversation(senderId, { state: "AWAITING_TOPUP_PLAN" });

  await msg.sendQuickReplies(
    senderId,
    "Нэмэх багцаа сонгоно уу:",
    packages.map((p) => {
      const gb = (Number(p.volume) / 1073741824).toFixed(0);
      const priceMnt = esimaccess.topupPriceToMnt(Number(p.price));
      return {
        title: `${gb} GB - ${priceMnt.toLocaleString()}₮`,
        payload: `TOPUPPLAN|${p.packageCode}|${convo.iccid}|${convo.order_no}`,
      };
    })
  );
  return true;
}

// Looks up the live price of a top-up package. Returns { gb, priceMnt } or null
// (after telling the customer something went wrong).
async function lookupTopupPackage(senderId, iccid, packageCode) {
  let packages;
  try {
    packages = await esimaccess.listTopupPackages(iccid);
  } catch (err) {
    console.error("listTopupPackages error:", err.message);
    await msg.sendText(senderId, "Уучлаарай, алдаа гарлаа. Дахин оролдоно уу.");
    return null;
  }

  const pkg = packages.find((p) => p.packageCode === packageCode);
  if (!pkg) {
    await msg.sendText(senderId, "Уучлаарай, энэ багц олдсонгүй. Дахин оролдоно уу.");
    return null;
  }

  return {
    gb: (Number(pkg.volume) / 1073741824).toFixed(0),
    priceMnt: esimaccess.topupPriceToMnt(Number(pkg.price)),
  };
}

// Customer picked a top-up package: ask how they want to pay.
// Nothing is created yet — the invoice / bank order is made for the chosen method only.
async function handleTopupPlanChosen(senderId, payload) {
  const [, packageCode, iccid, orderNo] = payload.split("|");

  const info = await lookupTopupPackage(senderId, iccid, packageCode);
  if (!info) return true;

  await db.upsertConversation(senderId, { state: "IDLE" });

  await msg.sendButtons(
    senderId,
    `${info.gb} GB нэмэх — ${info.priceMnt.toLocaleString()}₮. Төлбөрийн хэлбэрээ сонгоно уу. Төлбөр баталгаажмагц таны чат руу еСИМ суулгах QR болон линк очих болно. Асуух зүйл байвал ☎️ +976 99059967 дугаарт холбогдоорой.`,
    [
      { title: "QPAY төлөх", payload: `TOPUPQPAY|${packageCode}|${iccid}|${orderNo}` },
      { title: "Дансаар шилжүүлэх", payload: `TOPUPBANK|${packageCode}|${iccid}|${orderNo}` },
    ]
  );
  return true;
}

// Top-up paid with QPAY: create the byl invoice now.
async function handleTopupQpay(senderId, payload) {
  const [, packageCode, iccid, orderNo] = payload.split("|");

  const info = await lookupTopupPackage(senderId, iccid, packageCode);
  if (!info) return true;

  const invoice = await byl.createInvoice(
    info.priceMnt,
    `Beez eSIM Topup ${info.gb}GB - Order ${orderNo}`
  );

  await db.createTopupOrder(senderId, invoice.id, invoice.number, iccid, orderNo, packageCode, info.gb);

  await msg.sendButton(
    senderId,
    `${info.gb} GB нэмэх — ${info.priceMnt.toLocaleString()}₮. Төлбөрөө төлж дараа нь автоматаар нэмэгдэнэ:`,
    invoice.url,
    "QPAY төлөх"
  );

  await msg.sendText(
    senderId,
    `Хэрэв дээрх товч ажиллахгүй бол энэ холбоос дээр удаан дараад "Нээх Safari-аар" сонголтыг хийнэ үү:\n${invoice.url}`
  );

  // Bottom button: for customers whose QPAY did not work.
  await msg.sendQuickReplies(senderId, "Дансаар шилжүүлэх үү?", [
    { title: "Дансаар шилжүүлэх", payload: `TOPUPBANK|${packageCode}|${iccid}|${orderNo}` },
  ]);
  return true;
}

// Top-up paid by bank transfer: give the customer a unique order code for the note.
async function handleTopupBank(senderId, payload) {
  const [, packageCode, iccid, orderNo] = payload.split("|");

  const info = await lookupTopupPackage(senderId, iccid, packageCode);
  if (!info) return true;

  const bankCode = await bank.createBankTopupOrder(senderId, {
    amountMnt: info.priceMnt,
    iccid,
    orderNo,
    packageCode,
    gb: info.gb,
  });

  await msg.sendText(
    senderId,
    `Дансаар шилжүүлэх (${info.gb} GB дата нэмэх):\n` +
      `Банк: Худалдаа хөгжлийн банк\n` +
      `Нэр: Хулан\n` +
      `Данс: 416075929\n` +
      `IBAN: MN270004000416075929\n` +
      `Дүн: ${info.priceMnt.toLocaleString()}₮\n` +
      `Гүйлгээний утга: ${bankCode}\n\n` +
      `Гүйлгээний утга дээр ${bankCode} кодыг заавал бичнэ үү. Шилжүүлсний дараа гүйлгээний баримтын зургийг (screenshot) энд илгээнэ үү. Төлбөр баталгаажмагц дата автоматаар нэмэгдэнэ.`
  );
  return true;
}

module.exports = { handleMessage, matchDestination, sendMainMenu, DISPLAY_NAMES };
