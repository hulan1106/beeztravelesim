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
async function askCountry(senderId) {
  await msg.sendText(
    senderId,
    `Та аль улс руу явах вэ? 🌍\nУлсын нэрийг бичнэ үү (жишээ нь: Хятад, Солонгос, Япон).`
  );
}

// --- MAIN MENU (three buttons) ---
// Shown when a customer messages and the bot doesn't recognize the text.
// Quick-reply titles must stay under 20 characters.
async function sendMainMenu(senderId, text) {
  await msg.sendQuickReplies(
    senderId,
    text || "Сайн байна уу! 🐝 Beez Travel eSIM-д тавтай морил. Та сонголтоо хийнэ үү:",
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
    await msg.sendTe
