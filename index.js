
const dns = require("dns");
dns.setServers(["8.8.8.8", "8.8.4.4"]);

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");

const {
  MongoClient,
  ServerApiVersion,
  ObjectId,
} = require("mongodb");

const app = express();
const port = process.env.PORT || 8000;

app.use(cors());
// Bulk import-এর জন্য বড় JSON body দরকার হতে পারে
app.use(express.json({ limit: "10mb" }));

// ---------- ইমেইল নোটিফিকেশন (Resend) ----------
// নতুন ভর্তি আবেদন/বার্তা এলে NOTIFY_EMAIL-এ ইমেইল যাবে।
// RESEND_API_KEY না থাকলে নীরবে বাদ; ইমেইল ব্যর্থ হলেও জমা ব্যর্থ হবে না।
const notifyByEmail = (subject, lines) => {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return;
  const to = process.env.NOTIFY_EMAIL || "ggps1929@gmail.com";
  const from = process.env.NOTIFY_FROM || "onboarding@resend.dev";
  fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `গয়হাট্টা মডেল সরকারি প্রাথমিক বিদ্যালয় <${from}>`,
      to: [to],
      subject,
      text: lines.join("\n"),
    }),
  })
    .then(async (r) => {
      if (!r.ok) {
        console.error("Email notify failed:", r.status, await r.text());
      }
    })
    .catch((e) => console.error("Email notify error:", e.message));
};

// MongoDB Connection
const uri = process.env.MONGODB_URI;

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

// যেসব বিষয়ের নম্বর Total-এ যোগ হবে
const subjectKeys = [
  "environment",
  "bangla",
  "english",
  "math",
  "science",
  "bawobi",
  "religion",
  "others",
];

// বাংলা সংখ্যা (০-৯) ইংরেজি সংখ্যায় রূপান্তর
const bengaliDigits = "০১২৩৪৫৬৭৮৯";
const toEnglishDigits = (value) =>
  String(value).replace(/[০-৯]/g, (digit) =>
    String(bengaliDigits.indexOf(digit))
  );

// বাংলা/ইংরেজি সংখ্যার string-কে আসল সংখ্যায় রূপান্তর
// যেমন "৯৮" -> 98, "৯৮.৫" -> 98.5; সংখ্যা না হলে যেমন আছে তেমনই থাকে
const coerceNumber = (value) => {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    const converted = toEnglishDigits(value.trim());
    if (/^-?\d+(\.\d+)?$/.test(converted)) {
      return Number(converted);
    }
  }
  return value;
};

// সব বিষয়ের নম্বর সংখ্যায় রূপান্তর
const coerceSubjects = (subjects = {}) => {
  const coerced = {};
  for (const [subject, marks] of Object.entries(subjects)) {
    coerced[subject] = coerceNumber(marks);
  }
  return coerced;
};

// বিষয়ভিত্তিক নম্বর যাচাই: শুধু সংখ্যা, ০–১০০-এর মধ্যে
// ভুল থাকলে বাংলায় বার্তা, ঠিক থাকলে null
const marksValidationError = (subjects = {}) => {
  for (const [subject, marks] of Object.entries(subjects || {})) {
    if (marks === "" || marks === null || marks === undefined) continue;
    const mark = coerceNumber(marks);
    if (typeof mark !== "number" || !Number.isFinite(mark) || mark < 0 || mark > 100) {
      return "বিষয়ভিত্তিক নম্বর ০ থেকে ১০০-এর মধ্যে হতে হবে";
    }
  }
  return null;
};

// Calculate Total
const calculateTotal = (subjects = {}) => {
  return subjectKeys.reduce((sum, subject) => {
    return sum + (Number(coerceNumber(subjects[subject])) || 0);
  }, 0);
};

// Automatic Position Update
// Grouping: একই class + section + examName + academicYear
const updatePositions = async (
  resultsCollection,
  student
) => {
  // একই শ্রেণি, শাখা, পরীক্ষা ও শিক্ষাবর্ষ
  const groupQuery = {
    className: student.className,
    section: student.section,
    examName: student.examName,
    academicYear: student.academicYear,
  };

  // সংশ্লিষ্ট গ্রুপের সব Result সংগ্রহ
  const students = await resultsCollection
    .find(groupQuery)
    .sort({ total: -1, _id: 1 })
    .toArray();

  let previousTotal = null;
  let currentPosition = 0;

  const operations = students.map((item, index) => {
    const total = Number(item.total) || 0;

    // সমান Total হলে একই Position
    if (total !== previousTotal) {
      currentPosition = index + 1;
    }

    previousTotal = total;

    return {
      updateOne: {
        filter: {
          _id: item._id,
        },
        update: {
          $set: {
            position: currentPosition,
          },
        },
      },
    };
  });

  // একসঙ্গে সব Position Update
  if (operations.length > 0) {
    await resultsCollection.bulkWrite(operations);
  }

  return students.length;
};

// ---------- Student Registry Helpers ----------

// নাম তুলনার জন্য আশপাশের ফাঁকা জায়গা বাদ দেওয়া হয়
const normalizeName = (name) =>
  typeof name === "string" ? name.trim() : name;

// 8 digit-এর বেশি ID দিলে এই বার্তা দেখানো হয়
const STUDENT_ID_TOO_LONG_MESSAGE =
  "আইডি সর্বোচ্চ ৮ ডিজিটের হবে (যেমন: ২০২৬০০০১)";

// ID প্রয়োজনের চেয়ে লম্বা কিনা: বাংলা সংখ্যা ইংরেজি করে ও
// হাইফেন/ফাঁকা জায়গাসহ সংখ্যা ছাড়া বাকি সব বাদ দিয়ে
// digit 8-এর বেশি হলে (যেমন 202600001) লম্বা ধরা হয়।
// Shorthand-এ (YY + serial) serial সর্বোচ্চ 4 digit, তাই
// 7 digit shorthand (যেমন 2600001, serial 00001) canonical
// রূপে 9 digit হয়ে যায় বলে সেটাও লম্বা ধরা হয়।
const isStudentIdTooLong = (studentId) => {
  if (studentId === undefined || studentId === null) {
    return false;
  }
  const digits = toEnglishDigits(String(studentId)).replace(
    /\D/g,
    ""
  );
  if (digits.length > 8) {
    return true;
  }
  return (
    digits.length === 7 &&
    !digits.startsWith("20") &&
    Number(digits.slice(0, 2)) >= 15
  );
};

// Student ID-র canonical রূপ: YYYYNNNN (8 digit, হাইফেন ছাড়া)
// যেমন 20260001 (বাংলায় দেখানো হয় ২০২৬০০০১)
// Shorthand-ও চলবে — সবই একই canonical ID হবে:
//   261, 2601, 26001, 260001, 20260001, 2026-0001,
//   ২৬১, ২৬০১, ২৬০০১, ২৬০০০১, ২০২৬০০০১, ২০২৬-০০০১ -> 20260001
// নিয়ম: বাংলা সংখ্যা ইংরেজি হয়, সংখ্যা ছাড়া বাকি সব বাদ যায়;
//   "20" দিয়ে শুরু ও কমপক্ষে 5 digit হলে প্রথম 4 digit বছর,
//   বাকিটা serial; নাহলে 3-6 digit হলে প্রথম 2 digit দিয়ে
//   বছর (20YY), বাকিটা serial। Serial 4 digit-এ pad হয়।
// বছর 2015-2099 ও serial 1-9999 না হলে null (অবৈধ ID)
const normalizeStudentId = (studentId) => {
  if (studentId === undefined || studentId === null) {
    return null;
  }

  const digits = toEnglishDigits(String(studentId)).replace(
    /\D/g,
    ""
  );

  // 8 digit-এর বেশি হলে অবৈধ (যেমন 202600001 -> 20260001 নয়)
  if (digits.length > 8) {
    return null;
  }

  let year;
  let serialDigits;
  if (digits.startsWith("20") && digits.length >= 5) {
    year = Number(digits.slice(0, 4));
    serialDigits = digits.slice(4);
  } else if (digits.length >= 3 && digits.length <= 6) {
    year = 2000 + Number(digits.slice(0, 2));
    serialDigits = digits.slice(2);
  } else {
    return null;
  }

  const serial = Number(serialDigits);
  if (
    serialDigits.length > 4 ||
    year < 2015 ||
    year > 2099 ||
    !Number.isInteger(serial) ||
    serial < 1 ||
    serial > 9999
  ) {
    return null;
  }

  return `${year}${String(serial).padStart(4, "0")}`;
};

// Canonical ID (20260001) থেকে ভর্তির বছর বের করা;
// shorthand/পুরনো হাইফেনসহ ID দিলেও normalize করে বছর মেলে
const parseAdmissionYear = (studentId) => {
  const normalized = normalizeStudentId(studentId);
  return normalized
    ? Number(normalized.slice(0, 4))
    : undefined;
};

// অটো আইডি: ভর্তির বছর + ৪ ডিজিটের ক্রমিক (শ্রেণির সঙ্গে সম্পর্ক নেই)।
// ওই বছরের সবচেয়ে বড় ক্রমিকের পরেরটি দেওয়া হয় (max + 1)।
const computeNextStudentId = async (
  studentInfoCollection,
  studentsCollection,
  year
) => {
  const prefix = String(year);
  const [infoDocs, registryDocs] = await Promise.all([
    studentInfoCollection
      .find(
        { studentId: { $regex: `^${prefix}` } },
        { projection: { studentId: 1 } }
      )
      .toArray(),
    studentsCollection
      .find(
        { studentId: { $regex: `^${prefix}` } },
        { projection: { studentId: 1 } }
      )
      .toArray(),
  ]);
  let maxSerial = 0;
  for (const doc of [...infoDocs, ...registryDocs]) {
    const normalized = normalizeStudentId(doc.studentId);
    if (normalized && normalized.startsWith(prefix)) {
      const serial = Number(normalized.slice(4));
      if (serial > maxSerial) maxSerial = serial;
    }
  }
  const nextSerial = maxSerial + 1;
  if (nextSerial > 9999) return null;
  return {
    year,
    serial: nextSerial,
    studentId: `${prefix}${String(nextSerial).padStart(4, "0")}`,
  };
};

const validAdmissionYear = (value) => {
  const year = normalizeYear(value);
  return Number.isInteger(year) && year >= 2015 && year <= 2099
    ? year
    : null;
};

// পুরনো হাইফেনসহ studentId (2026-0001) canonical রূপে
// (20260001) রূপান্তরের idempotent startup migration।
// প্রতিবার boot-এ চলে; ইতিমধ্যে রূপান্তরিত থাকলে no-op।
// Unique-indexed collection-এ target ID আগে থেকে থাকলে বা
// দুটি record একই target-এ গেলে সেই record বাদ (skip) যায়।
// Log-এ শুধু সংখ্যা থাকে, কোনো ব্যক্তিগত তথ্য নয়।
const migrateStudentIds = async (
  collection,
  collectionName,
  { unique = false } = {}
) => {
  try {
    const docs = await collection
      .find(
        { studentId: { $exists: true, $ne: null } },
        { projection: { studentId: 1 } }
      )
      .toArray();

    const existingIds = new Set(
      docs.map((doc) => String(doc.studentId))
    );
    const claimedTargets = new Set();
    const operations = [];
    let skippedConflicts = 0;
    let skippedInvalid = 0;

    for (const doc of docs) {
      const normalized = normalizeStudentId(doc.studentId);
      if (!normalized) {
        skippedInvalid += 1;
        continue;
      }
      if (normalized === doc.studentId) {
        continue;
      }
      if (
        unique &&
        (existingIds.has(normalized) ||
          claimedTargets.has(normalized))
      ) {
        skippedConflicts += 1;
        continue;
      }
      claimedTargets.add(normalized);
      operations.push({
        updateOne: {
          filter: { _id: doc._id, studentId: doc.studentId },
          update: { $set: { studentId: normalized } },
        },
      });
    }

    let updated = 0;
    if (operations.length > 0) {
      const result = await collection.bulkWrite(operations, {
        ordered: false,
      });
      updated = result.modifiedCount;
    }

    console.log(
      `[student-id-migration] ${collectionName}: ` +
        `scanned=${docs.length} updated=${updated} ` +
        `skippedConflicts=${skippedConflicts} ` +
        `skippedInvalid=${skippedInvalid}`
    );
  } catch (error) {
    // Migration ব্যর্থ হলেও server চালু থাকে; পরের boot-এ আবার চেষ্টা হবে
    console.error(
      `[student-id-migration] ${collectionName}: failed ` +
        `(code=${error.code ?? "unknown"})`
    );
  }
};

// বছর string আকারে এলে সংখ্যায় রূপান্তর
// (যেমন "2025" -> 2025, "২০২৫" -> 2025)
const normalizeYear = (year) => {
  if (typeof year === "string") {
    const converted = toEnglishDigits(year.trim());
    if (/^\d+$/.test(converted)) {
      return Number(converted);
    }
  }
  return year;
};

// শাখা: শাখা না থাকলে সংরক্ষিত মান "প্রযোজ্য নয়"
// Excel-এ ফাঁকা/"-"/"—" দিলেও একই মান হবে
const SECTION_NA = "প্রযোজ্য নয়";
const normalizeSection = (value) => {
  const raw = String(value ?? "").trim();
  if (["", "-", "—", "–", "নেই", "প্রযোজ্য নয়", "প্রযোজ্য নয়", "n/a", "na", "none"].includes(raw.toLowerCase()))
    return SECTION_NA;
  return raw.replace(/\s*শাখা\s*$/, "").trim() || SECTION_NA;
};

const idConflictMessage = (existingName) =>
  `এই আইডিটি ${existingName}-এর জন্য ব্যবহৃত হয়েছে, অন্য আইডি দিন`;

const duplicateResultMessage =
  "এই শিক্ষার্থীর এই শিক্ষাবর্ষ ও পরীক্ষার ফলাফল ইতিমধ্যে রয়েছে";

// Registry-তে রাখা যায় এমন field গুলো দিয়ে Student document তৈরি
const buildStudentDoc = (source = {}) => {
  const studentId = normalizeStudentId(source.studentId);

  const doc = {
    studentId,
    name: normalizeName(source.name),
    createdAt: new Date(),
  };

  if (source.fatherName !== undefined) {
    doc.fatherName = source.fatherName;
  }
  if (source.motherName !== undefined) {
    doc.motherName = source.motherName;
  }
  if (source.gender !== undefined) {
    doc.gender = source.gender;
  }

  const admissionYear =
    source.admissionYear !== undefined &&
    source.admissionYear !== null &&
    source.admissionYear !== ""
      ? normalizeYear(source.admissionYear)
      : parseAdmissionYear(studentId);

  if (admissionYear !== undefined) {
    doc.admissionYear = admissionYear;
  }

  return doc;
};

// Result document তৈরি: _id/total/position বাইরে থেকে নেওয়া হয় না,
// roll/fatherName/motherName/gender সহ বাকি field যেমন আছে তেমনই থাকে
const buildResultDoc = (source = {}) => {
  const {
    _id,
    total: ignoredTotal,
    position: ignoredPosition,
    ...rest
  } = source;

  const doc = {
    ...rest,
    // বাংলা সংখ্যায় দেওয়া নম্বর সংখ্যায় রূপান্তরিত হয়ে সংরক্ষিত হয়
    subjects: coerceSubjects(source.subjects || {}),
  };

  if (doc.roll !== undefined) {
    doc.roll = coerceNumber(doc.roll);
  }
  doc.section = normalizeSection(doc.section);

  if (doc.studentId !== undefined && doc.studentId !== null) {
    doc.studentId = normalizeStudentId(doc.studentId);
  }
  if (typeof doc.name === "string") {
    doc.name = doc.name.trim();
  }
  if (doc.academicYear !== undefined) {
    doc.academicYear = normalizeYear(doc.academicYear);
  }

  doc.total = calculateTotal(doc.subjects);
  doc.position = 0;

  return doc;
};


// ---------- Student Info Helpers ----------

// শ্রেণির canonical নাম (results-এ ব্যবহৃত বানান অনুযায়ী)
const CLASS_NAMES = ["প্রথম", "দ্বিতীয়", "তৃতীয়", "চতুর্থ", "পঞ্চম"];

// "দ্বিতীয়" (য + ়) আর "দ্বিতীয়" (য়) — দুই বানানই এক ধরা হয়;
// সংখ্যা (1, "২", "৩য়") দিলেও canonical নামে রূপান্তর হয়
const normalizeClassName = (value) => {
  if (value === undefined || value === null || value === "") {
    return value;
  }
  const text = toEnglishDigits(String(value).trim()).replace(
    /য\u09bc/g,
    "য়"
  );
  if (CLASS_NAMES.includes(text)) {
    return text;
  }
  const numeric = /^([1-5])(ম|য়|র্থ)?$/.exec(text);
  if (numeric) {
    return CLASS_NAMES[Number(numeric[1]) - 1];
  }
  return typeof value === "string" ? value.trim() : value;
};

const classIndexOf = (value) =>
  CLASS_NAMES.indexOf(normalizeClassName(value));

const STUDENT_INFO_STATUSES = ["active", "promoted", "repeat", "completed", "left", "inactive"];
// বর্তমানে অধ্যয়নরত ধরা হয় (সংখ্যা/হাজিরা/প্রমোশনে আসবে)
const CURRENT_STUDENT_STATUSES = ["active", "promoted", "repeat"];
const STUDENT_STATUS_ALIASES = {
  active: "active", "অধ্যয়নরত": "active",
  promoted: "promoted", "শ্রেণি প্রোমোশন": "promoted", "প্রমোশন": "promoted",
  repeat: "repeat", repeater: "repeat", "পুনরাবৃত্তি": "repeat",
  completed: "completed", graduated: "completed",
  "পঞ্চম শ্রেণি সমাপ্ত": "completed", "উত্তীর্ণ": "completed",
  left: "left", "অন্যত্র চলে গেছে": "left", "চলে গেছে": "left",
  "বিদ্যালয় ত্যাগ": "left",
  inactive: "inactive", "নিষ্ক্রিয়": "inactive", "নিষ্ক্রিয়": "inactive",
};
const normalizeStudentStatus = (value) =>
  value === undefined || value === null || value === ""
    ? value
    : STUDENT_STATUS_ALIASES[String(value).trim()];
const isCurrentStudentStatus = (value) =>
  !value || CURRENT_STUDENT_STATUSES.includes(normalizeStudentStatus(value));
const STUDENT_STATUS_ERROR =
  "বর্তমান অবস্থা হতে হবে অধ্যয়নরত, শ্রেণি প্রোমোশন, পুনরাবৃত্তি, পঞ্চম শ্রেণি সমাপ্ত, অন্যত্র চলে গেছে অথবা নিষ্ক্রিয়";

// এই field গুলো public GET-এ কখনো যাবে না
const STUDENT_INFO_PRIVATE_FIELDS = [
  "fatherMobile",
  "motherMobile",
  "village",
  "remarks",
  // জন্মতারিখ সংবেদনশীল — public GET-এ কখনো যাবে না
  "dateOfBirth",
  // শিক্ষার্থীর ছবি ব্যক্তিগত — public GET-এ কখনো যাবে না
  "photo",
];

// শিক্ষার্থীর ছবি: base64 data URI (jpeg/png/webp), সর্বোচ্চ ~300KB
// (frontend ছবি ছোট/compress করে পাঠায়)। খালি string = ছবি মোছা।
const PHOTO_MAX_CHARS = 420000; // ~300KB binary-র base64 আকার
const PHOTO_ERROR_MESSAGE =
  "ছবি ঠিকমতো দেওয়া হয়নি — JPG/PNG/WEBP ছবি দিন, আকার ছোট হতে হবে";
const photoFieldError = (value) => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return PHOTO_ERROR_MESSAGE;
  if (value.length > PHOTO_MAX_CHARS) return PHOTO_ERROR_MESSAGE;
  return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/.test(value)
    ? ""
    : PHOTO_ERROR_MESSAGE;
};

// জন্মতারিখ একরূপ করা: YYYY-MM-DD আকারে সংরক্ষণ।
// DD-MM-YYYY / DD/MM/YYYY / বাংলা সংখ্যাও চলবে; ভুল হলে undefined
const normalizeDateOfBirth = (value) => {
  if (value === undefined || value === null || value === "") return value;
  const text = toEnglishDigits(String(value).trim());
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  let y, mo, d;
  if (m) { y=+m[1]; mo=+m[2]; d=+m[3]; }
  else {
    m = /^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/.exec(text);
    if (!m) return undefined;
    d=+m[1]; mo=+m[2]; y=+m[3];
  }
  const dt = new Date(Date.UTC(y, mo-1, d));
  if (dt.getUTCFullYear()!==y || dt.getUTCMonth()!==mo-1 || dt.getUTCDate()!==d) return undefined;
  const pad=(n)=>String(n).padStart(2,"0");
  return `${y}-${pad(mo)}-${pad(d)}`;
};

// মোবাইল নম্বর: ঠিক ১১ ডিজিট (01 দিয়ে শুরু), বেশিও না কমও না।
// বাংলা সংখ্যা চলবে; +880/880 prefix হলে 0 বসিয়ে রূপান্তর।
const MOBILE_ERROR_MESSAGE =
  "মোবাইল নম্বর ১১ ডিজিটের হতে হবে (যেমন: ০১৭১৬৬৫১৯৪৬)";
const normalizeMobileNumber = (value) => {
  let digits = toEnglishDigits(String(value ?? "")).replace(/[\s\-()]/g, "");
  if (digits.startsWith("+880")) digits = "0" + digits.slice(4);
  else if (digits.startsWith("880") && digits.length === 13)
    digits = "0" + digits.slice(3);
  return digits;
};
const isValidMobileNumber = (value) =>
  /^01[3-9]\d{8}$/.test(normalizeMobileNumber(value));
// ভরা থাকলে যাচাই; খালি/undefined হলে ঠিক আছে (ঐচ্ছিক ঘর)
const mobileFieldError = (value) =>
  value === undefined || value === null || String(value).trim() === ""
    ? ""
    : isValidMobileNumber(value)
      ? ""
      : MOBILE_ERROR_MESSAGE;

const STUDENT_INFO_PUBLIC_FIELDS = [
  "studentId",
  "name",
  "gender",
  "currentClass",
  "currentSection",
  "currentRoll",
  "status",
  "admissionYear",
  "academicYear",
  "fatherName",
  "motherName",
];

// Admin যাচাই:
// - ADMIN_API_KEY env সেট থাকলে x-admin-key header হুবহু মিলতে হবে
//   (মিললে full field + write; না মিললে public field, write-এ 401)
// - env সেট না থাকলে write চলবে, কিন্তু private field দেখতে
//   x-admin-key header (যেকোনো মান) পাঠাতে হবে
// Key কখনো log/print করা হয় না
const isAdminRequest = (req) => {
  const configuredKey = process.env.ADMIN_API_KEY;
  const providedKey = req.get("x-admin-key");
  if (configuredKey) {
    return providedKey === configuredKey;
  }
  return providedKey !== undefined && providedKey !== "";
};


// ---------- ফলাফল প্রকাশ নিয়ন্ত্রণ ----------
// প্রতি শিক্ষাবর্ষ + পরীক্ষা অনুযায়ী প্রকাশিত/অপ্রকাশিত। সেটিংস frontend-এর
// সঙ্গে একই ডেটাবেসের app-settings collection-এ (_id: "result-publish")।
// ডিফল্ট: ২০২৬ ও আগের সব প্রকাশিত; পরের বছরগুলো Admin প্রকাশ না করা
// পর্যন্ত অপ্রকাশিত। নির্ধারিত তারিখ-সময় (publishAt) পার হলে অটো-প্রকাশ।
const RESULT_PUBLISH_DEFAULT_YEAR = 2026;
const normalizeExamName = (value) =>
  String(value || "")
    .trim()
    .replace(/য\u09bc/g, "\u09df")
    .replace(/\s+/g, " ");
const resultPublishKey = (year, examName) =>
  `${normalizeYear(year)}|${normalizeExamName(examName)}`;
const isResultPublished = (year, examName, entries, now = new Date()) => {
  const entry = entries?.[resultPublishKey(year, examName)];
  if (entry) {
    if (entry.published === true) return true;
    if (entry.publishAt && new Date(entry.publishAt) <= now) return true;
    return false;
  }
  const y = normalizeYear(year);
  return Number.isInteger(y) && y <= RESULT_PUBLISH_DEFAULT_YEAR;
};
const toBengaliDigits = (value) =>
  String(value ?? "").replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[d]);
const resultPublishMessage = (year, examName, entries) => {
  const entry = entries?.[resultPublishKey(year, examName)];
  if (entry?.message) return entry.message;
  if (entry?.publishAt) {
    const dateText = new Intl.DateTimeFormat("bn-BD", {
      timeZone: "Asia/Dhaka",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date(entry.publishAt));
    const timeText = new Intl.DateTimeFormat("bn-BD", {
      timeZone: "Asia/Dhaka",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(entry.publishAt));
    return `ফলাফল প্রকাশের কাজ চলছে। আগামী ${dateText} ${timeText}-এ ফলাফল প্রকাশ করা হবে।`;
  }
  return "ফলাফল প্রকাশের কাজ চলছে। শীঘ্রই ফলাফল প্রকাশ করা হবে।";
};

// Write অনুমতি আছে কিনা; না থাকলে 401 পাঠিয়ে false ফেরত দেয়
const requireWriteAccess = (req, res) => {
  if (process.env.ADMIN_API_KEY && !isAdminRequest(req)) {
    res.status(401).send({
      message: "অনুমতি নেই: সঠিক admin key দরকার",
    });
    return false;
  }
  return true;
};

// ---------- অডিট: কে, কখন হালনাগাদ করেছেন ----------
// পরিচয় শুধু frontend সার্ভার (সেশন যাচাই করে) x-actor-* হেডারে পাঠায় এবং
// admin key মিললেই বিশ্বাস করা হয়; ব্রাউজার সরাসরি নাম বসাতে পারবে না।
const actorFromRequest = (req) => {
  if (!isAdminRequest(req)) return null;
  const decode = (v) => { try { return decodeURIComponent(String(v || "")).trim().slice(0,120); } catch { return ""; } };
  const name = decode(req.get("x-actor-name"));
  if (!name) return null;
  return { name, role: decode(req.get("x-actor-role")) || null, id: decode(req.get("x-actor-id")) || null };
};
const auditFields = (req) => {
  const actor = actorFromRequest(req);
  return actor ? { lastUpdatedBy: actor, lastUpdatedAt: new Date() } : {};
};
const logAudit = async (collection, req, entry) => {
  try {
    const actor = actorFromRequest(req);
    if (!actor || !collection) return;
    await collection.insertOne({ ...entry, actor, at: new Date() });
  } catch (e) { console.error("Audit log failed:", e.message); }
};
const stripAudit = (doc) => { if (!doc) return doc; const { lastUpdatedBy, lastUpdatedAt, ...rest } = doc; return rest; };

// ---------- Student PIN (শিক্ষার্থী লগইন পিন) ----------
// পিন ৬ ডিজিটের সংখ্যা; বাংলা সংখ্যা দিলেও ইংরেজিতে রূপান্তর হয়
const PIN_FORMAT_MESSAGE = "পিন ৬ ডিজিটের সংখ্যা হতে হবে";
const normalizePin = (pin) => {
  if (pin === undefined || pin === null) {
    return null;
  }
  const digits = toEnglishDigits(String(pin).trim());
  return /^\d{6}$/.test(digits) ? digits : null;
};

// পিন কখনো plain সংরক্ষণ হয় না: scrypt hash, "salt:hash" (hex) আকারে
// N=8192: একসাথে শত শত পিন তৈরির (bulk) সময় যুক্তিসংগত রাখতে
const PIN_SCRYPT_OPTIONS = { N: 8192, r: 8, p: 1 };
const hashPin = (pin) => {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .scryptSync(pin, salt, 64, PIN_SCRYPT_OPTIONS)
    .toString("hex");
  return `${salt}:${hash}`;
};
const verifyPinHash = (pin, pinHash) => {
  if (typeof pinHash !== "string") {
    return false;
  }
  const [salt, hash] = pinHash.split(":");
  if (!salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, "hex");
  const actual = crypto.scryptSync(
    pin,
    salt,
    64,
    PIN_SCRYPT_OPTIONS
  );
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
};

// লগইনের পর frontend-কে দেওয়া token: base64url(payload).base64url(HMAC)
// Frontend ADMIN_API_KEY দিয়ে signature যাচাই করে, তাই signing key
// হিসেবে ADMIN_API_KEY-ই ব্যবহার হয় (না থাকলে একই fallback)
const studentTokenSecret = () =>
  process.env.ADMIN_API_KEY || "school-pin-secret";
const signStudentToken = (studentId, mustChange) => {
  const payload = Buffer.from(
    JSON.stringify({
      sub: studentId,
      exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
      mustChange: !!mustChange,
    })
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", studentTokenSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
};
// Token যাচাই (internal helper; frontend নিজের মতো করে যাচাই করে)
const verifyStudentToken = (token) => {
  if (typeof token !== "string") {
    return null;
  }
  const [payload, signature] = token.split(".");
  if (!payload || !signature) {
    return null;
  }
  const expected = crypto
    .createHmac("sha256", studentTokenSecret())
    .update(payload)
    .digest();
  const provided = Buffer.from(signature, "base64url");
  if (
    expected.length !== provided.length ||
    !crypto.timingSafeEqual(expected, provided)
  ) {
    return null;
  }
  try {
    const data = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );
    if (!data.sub || data.exp * 1000 <= Date.now()) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
};

// ভুল পিনের সীমা: পরপর ৫ বার ভুল হলে ১৫ মিনিট lock
const STUDENT_PIN_MAX_ATTEMPTS = 5;
const STUDENT_PIN_LOCK_MS = 15 * 60 * 1000;
const isPinLocked = (doc) =>
  !!(
    doc?.lockUntil &&
    new Date(doc.lockUntil).getTime() > Date.now()
  );
const registerFailedPinAttempt = async (
  studentPinsCollection,
  doc
) => {
  const attempts = (doc.attempts || 0) + 1;
  const update =
    attempts >= STUDENT_PIN_MAX_ATTEMPTS
      ? {
          attempts: 0,
          lockUntil: new Date(
            Date.now() + STUDENT_PIN_LOCK_MS
          ),
        }
      : { attempts };
  await studentPinsCollection.updateOne(
    { studentId: doc.studentId },
    { $set: { ...update, updatedAt: new Date() } }
  );
};

// ---------- School settings (বিদ্যালয়ের তথ্য) ----------
// অন্য বিদ্যালয়ও সাইট ব্যবহার করতে পারবে বলে সনদপত্রের হেডারের তথ্য
// এন্ট্রি দিয়ে বদলানো যায়। কিছু সংরক্ষণ না থাকলে নিচের ডিফল্টই ফিরবে।
const DEFAULT_SCHOOL_SETTINGS = {
  name: "গয়হাট্টা মডেল সরকারি প্রাথমিক বিদ্যালয়",
  address: "গ্রাম: পারকুল, ডাকঘর: গয়হাট্টা-৬৭৬২, উল্লাপাড়া, সিরাজগঞ্জ",
  established: "১৯২৯",
  emisCode: "91115010701",
  schoolCode: "১১৭৮৫৩",
  email: "ggps1929@gmail.com",
  logo: null,
};
const SCHOOL_SETTINGS_FIELDS = [
  "name",
  "address",
  "established",
  "emisCode",
  "schoolCode",
  "email",
];
const publicSchoolSettings = (doc) => {
  const settings = { ...DEFAULT_SCHOOL_SETTINGS };
  if (doc) {
    for (const field of SCHOOL_SETTINGS_FIELDS) {
      if (typeof doc[field] === "string" && doc[field].trim()) {
        settings[field] = doc[field];
      }
    }
    settings.logo = doc.logo || null;
    if (doc.updatedAt) settings.updatedAt = doc.updatedAt;
  }
  settings.isDefault =
    !settings.logo &&
    SCHOOL_SETTINGS_FIELDS.every(
      (field) => settings[field] === DEFAULT_SCHOOL_SETTINGS[field]
    );
  return settings;
};

const sanitizeStudentInfo = (doc, req) => {
  if (!doc) {
    return doc;
  }
  if (isAdminRequest(req)) {
    return doc;
  }
  const publicDoc = { _id: doc._id };
  for (const field of STUDENT_INFO_PUBLIC_FIELDS) {
    if (doc[field] !== undefined) {
      publicDoc[field] = doc[field];
    }
  }
  return publicDoc;
};


// ---------- শিক্ষাবর্ষভিত্তিক ইতিহাস ----------
// প্রতি শিক্ষাবর্ষে শিক্ষার্থী কোন শ্রেণি/শাখা/রোলে ছিল তা আলাদা
// collection-এ থাকে, যাতে প্রমোশনের পরও আগের বছরের তালিকা দেখা যায়।
const ALL_CLASS_NAMES = ["প্রাক-প্রাথমিক ৪+", "প্রাক-প্রাথমিক ৫+", ...CLASS_NAMES];
const allClassIndexOf = (value) =>
  ALL_CLASS_NAMES.indexOf(normalizeClassName(value));

const yearHistoryEntry = (doc, options = {}) => {
  const year = normalizeYear(options.academicYear ?? doc?.academicYear);
  const studentId = normalizeStudentId(doc?.studentId);
  if (!studentId || typeof year !== "number") return null;
  return {
    studentId,
    academicYear: year,
    currentClass: normalizeClassName(options.currentClass ?? doc.currentClass) ?? null,
    currentSection: normalizeSection(options.currentSection ?? doc.currentSection) ?? null,
    currentRoll: coerceNumber(options.currentRoll ?? doc.currentRoll) ?? null,
    status: normalizeStudentStatus(options.status ?? doc.status) || "active",
    reconstructed: options.reconstructed === true,
    source: options.source || "current",
    sourcePriority: options.sourcePriority ?? (options.reconstructed ? 1 : 3),
  };
};

const saveYearHistoryEntries = async (collection, entries) => {
  let valid = entries.filter(Boolean);
  if (!collection || valid.length === 0) return;
  // কম অগ্রাধিকারের পুনর্গঠন আসল snapshot মুছে ফেলবে না
  const existing = await collection
    .find({ $or: valid.map((e) => ({ studentId: e.studentId, academicYear: e.academicYear })) })
    .toArray()
    .catch(() => []);
  const existingByKey = new Map(existing.map((e) => [`${e.studentId}|${e.academicYear}`, e]));
  valid = valid.filter((e) => {
    const prev = existingByKey.get(`${e.studentId}|${e.academicYear}`);
    return !prev || e.sourcePriority >= (prev.sourcePriority ?? 3);
  });
  if (valid.length === 0) return;
  const now = new Date();
  await collection.bulkWrite(
    valid.map((entry) => ({
      updateOne: {
        filter: { studentId: entry.studentId, academicYear: entry.academicYear },
        update: {
          $set: { ...entry, updatedAt: now },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  ).catch((e) => console.error("Year history save failed:", e.message));
};

// আগের বছরের তালিকা পুনর্গঠন: প্রমোশন snapshot (আসল) > ফলাফল > বিপরীত প্রমোশন
const backfillYearHistory = async (year, collections) => {
  const { studentInfoCollection, studentYearHistoryCollection, promotionLogsCollection, resultsCollection } = collections;
  const [students, existingEntries, logs, yearResults] = await Promise.all([
    studentInfoCollection.find().toArray(),
    studentYearHistoryCollection.find({ academicYear: year }).toArray(),
    promotionLogsCollection.find({}).sort({ createdAt: 1 }).toArray(),
    resultsCollection.find({ academicYear: { $in: [year, String(year)] } }).toArray(),
  ]);
  const byId = new Map(students.map((d) => [d.studentId, d]));
  const existingById = new Map(existingEntries.map((d) => [d.studentId, d]));
  const candidates = new Map();
  const addCandidate = (entry) => {
    if (!entry || !byId.has(entry.studentId)) return;
    const prev = candidates.get(entry.studentId);
    if (!prev || entry.sourcePriority >= prev.sourcePriority) candidates.set(entry.studentId, entry);
  };
  // বিপরীত প্রমোশন (সবচেয়ে কম অগ্রাধিকার): পরের বছর থেকে আগের শ্রেণি
  for (const doc of students) {
    const docYear = normalizeYear(doc.academicYear);
    const admissionYear = normalizeYear(doc.admissionYear) ?? parseAdmissionYear(doc.studentId);
    if (typeof docYear !== "number" || docYear <= year) continue;
    if (typeof admissionYear === "number" && admissionYear > year) continue;
    let idx = allClassIndexOf(doc.currentClass);
    if (idx < 0) continue;
    // পঞ্চম শ্রেণি সমাপ্ত হলে ওই বছরেই পঞ্চম শ্রেণিতে ছিল
    if (!(normalizeStudentStatus(doc.status) === "completed" && docYear === year + 1)) {
      idx -= docYear - year;
    }
    if (idx < 0) continue;
    const cls = ALL_CLASS_NAMES[idx];
    addCandidate(yearHistoryEntry(doc, {
      academicYear: year,
      currentClass: cls,
      currentSection: cls.startsWith("প্রাক-প্রাথমিক") ? "প্রযোজ্য নয়" : doc.currentSection,
      status: "active",
      reconstructed: true,
      source: "reverse-promotion",
      sourcePriority: 1,
    }));
  }
  // ফলাফল থেকে (শ্রেণি/শাখা/রোল)
  const resultById = new Map();
  for (const r of yearResults) {
    const id = normalizeStudentId(r.studentId);
    if (!id) continue;
    const prev = resultById.get(id);
    const score = (/চূড়ান্ত|বার্ষিক/.test(String(r.examName || "")) ? 2 : 0) + (r.roll != null ? 1 : 0);
    if (!prev || score >= prev.score) resultById.set(id, { doc: r, score });
  }
  for (const [id, { doc: r }] of resultById) {
    const base = byId.get(id);
    if (!base) continue;
    addCandidate(yearHistoryEntry(base, {
      academicYear: year,
      currentClass: r.className,
      currentSection: r.section,
      currentRoll: r.roll,
      status: "active",
      reconstructed: true,
      source: "results",
      sourcePriority: 2,
    }));
  }
  // প্রমোশন snapshot (আসল অবস্থা)
  for (const log of logs) {
    for (const snap of log.snapshot || []) {
      const snapYear = normalizeYear(snap.academicYear) ?? normalizeYear(log.fromYear);
      if (snapYear !== year) continue;
      addCandidate(yearHistoryEntry(snap, {
        academicYear: year,
        reconstructed: false,
        source: "promotion-snapshot",
        sourcePriority: 3,
      }));
    }
  }
  // বর্তমান রেকর্ড ওই বছরেই থাকলে সেটাই আসল
  for (const doc of students) {
    if (normalizeYear(doc.academicYear) === year) {
      addCandidate(yearHistoryEntry(doc, { source: "current", sourcePriority: 3 }));
    }
  }
  const toSave = [...candidates.values()].filter((entry) => {
    const existing = existingById.get(entry.studentId);
    return !existing || entry.sourcePriority >= (existing.sourcePriority ?? 3);
  });
  await saveYearHistoryEntries(studentYearHistoryCollection, toSave);
  return { students, byId };
};

// Body থেকে student-info field বের করা (create/patch/bulk সবার জন্য)
// বাংলা সংখ্যার roll/year সংখ্যায় রূপান্তর হয়
const extractStudentInfoFields = (source = {}) => {
  const fields = {};
  const stringFields = [
    "name",
    "gender",
    "fatherName",
    "fatherMobile",
    "motherName",
    "motherMobile",
    "village",
    "remarks",
    "currentSection",
  ];
  for (const field of stringFields) {
    if (source[field] !== undefined) {
      fields[field] =
        typeof source[field] === "string"
          ? source[field].trim()
          : source[field];
    }
  }
  if (fields.currentSection !== undefined) {
    fields.currentSection = normalizeSection(fields.currentSection);
  }
  for (const field of ["fatherMobile", "motherMobile"]) {
    if (fields[field]) fields[field] = normalizeMobileNumber(fields[field]);
  }
  if (source.currentClass !== undefined) {
    fields.currentClass = normalizeClassName(source.currentClass);
  }
  if (source.photo !== undefined && !photoFieldError(source.photo)) {
    // খালি string হলে ছবি মুছে যাবে; bulk/Excel-এ photo না থাকলে
    // আগের ছবি অপরিবর্তিত থাকে (Excel-এ ছবি থাকে না)
    fields.photo = source.photo;
  }
  if (source.dateOfBirth !== undefined) {
    const dob = normalizeDateOfBirth(source.dateOfBirth);
    if (dob !== undefined) fields.dateOfBirth = dob;
  }
  if (source.currentRoll !== undefined) {
    fields.currentRoll = coerceNumber(source.currentRoll);
  }
  if (source.admissionYear !== undefined) {
    fields.admissionYear = normalizeYear(source.admissionYear);
  }
  if (source.academicYear !== undefined) {
    fields.academicYear = normalizeYear(source.academicYear);
  }
  if (source.status !== undefined) {
    fields.status = normalizeStudentStatus(source.status);
  }
  return fields;
};

const isValidStatus = (status) =>
  status === undefined || normalizeStudentStatus(status) !== undefined;

// student-info থেকে students registry sync করা
// (registry-তে না থাকলে তৈরি হয়, থাকলে নামসহ মূল তথ্য হালনাগাদ হয়)
const syncRegistryFromInfo = async (studentsCollection, info) => {
  const setFields = { name: normalizeName(info.name) };
  for (const field of ["fatherName", "motherName", "gender"]) {
    if (info[field] !== undefined) {
      setFields[field] = info[field];
    }
  }
  const admissionYear =
    info.admissionYear !== undefined
      ? info.admissionYear
      : parseAdmissionYear(info.studentId);
  if (admissionYear !== undefined) {
    setFields.admissionYear = admissionYear;
  }
  await studentsCollection.updateOne(
    { studentId: info.studentId },
    {
      $set: setFields,
      $setOnInsert: {
        studentId: info.studentId,
        createdAt: new Date(),
      },
    },
    { upsert: true }
  );
};

// Result থেকে minimal student-info তৈরি (শুধু না থাকলেই;
// থাকলে private field সহ কোনো তথ্যই বদলায় না)
const minimalStudentInfoDoc = (resultDoc) => {
  const doc = {
    studentId: resultDoc.studentId,
    name: normalizeName(resultDoc.name),
    status: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  if (resultDoc.gender !== undefined) doc.gender = resultDoc.gender;
  if (resultDoc.fatherName !== undefined) {
    doc.fatherName = resultDoc.fatherName;
  }
  if (resultDoc.motherName !== undefined) {
    doc.motherName = resultDoc.motherName;
  }
  if (resultDoc.className !== undefined) {
    doc.currentClass = normalizeClassName(resultDoc.className);
  }
  if (resultDoc.section !== undefined) {
    doc.currentSection = normalizeSection(resultDoc.section);
  }
  if (resultDoc.roll !== undefined) {
    doc.currentRoll = coerceNumber(resultDoc.roll);
  }
  if (resultDoc.academicYear !== undefined) {
    doc.academicYear = normalizeYear(resultDoc.academicYear);
  }
  const admissionYear = parseAdmissionYear(resultDoc.studentId);
  if (admissionYear !== undefined) {
    doc.admissionYear = admissionYear;
  }
  return doc;
};

const ensureMinimalStudentInfo = async (
  studentInfoCollection,
  resultDocs,
  studentYearHistoryCollection = null
) => {
  const operations = resultDocs
    .filter((doc) => doc.studentId && doc.name)
    .map((doc) => ({
      updateOne: {
        filter: { studentId: doc.studentId },
        update: { $setOnInsert: minimalStudentInfoDoc(doc) },
        upsert: true,
      },
    }));
  if (operations.length > 0) {
    await studentInfoCollection.bulkWrite(operations, {
      ordered: false,
    });
  }
  if (studentYearHistoryCollection) {
    await saveYearHistoryEntries(
      studentYearHistoryCollection,
      resultDocs.map((doc) =>
        yearHistoryEntry(minimalStudentInfoDoc(doc), {
          reconstructed: true,
          source: "results",
          sourcePriority: 2,
        })
      )
    );
  }
};

const BULK_LIMIT = 3000;

async function run() {
  try {
    await client.connect();

    const db = client.db("school-website");
    const resultsCollection = db.collection("results");
    const studentsCollection = db.collection("students");
    const studentInfoCollection = db.collection("student-info");
    const promotionLogsCollection =
      db.collection("promotion-logs");
    const studentYearHistoryCollection =
      db.collection("student-year-history");
    await studentYearHistoryCollection
      .createIndex({ studentId: 1, academicYear: 1 }, { unique: true })
      .catch(() => {});
    const admissionApplicationsCollection =
      db.collection("admissionApplications");
    const schoolSettingsCollection = db.collection("school-settings");
    const feedbackCollection = db.collection("feedback-messages");
    const studentPinsCollection = db.collection("studentPins");
    const appSettingsCollection = db.collection("app-settings");
    const auditLogsCollection = db.collection("audit-logs");
    const notificationsCollection = db.collection("notifications");
    // নোটিফিকেশন ঘণ্টা: frontend একই collection থেকে অনুমতি অনুযায়ী পড়ে।
    // লেখায় গোপন তথ্য (মোবাইল/জন্মতারিখ/আইডি নম্বর) রাখা হয় না।
    const notify = async (req, { type, title, body = "", href = "/", roles = [], studentIds = [] }) => {
      try {
        const actor = req ? actorFromRequest(req) : null;
        await notificationsCollection.insertOne({
          type, title: String(title).slice(0, 200), body: String(body).slice(0, 300), href,
          audience: { roles, userIds: [], studentIds: studentIds.filter(Boolean).map(String) },
          actorKey: actor?.id ? `user:${actor.id}` : null,
          readBy: [], createdAt: new Date(),
        });
      } catch (e) { console.error("Notification failed:", e.message); }
    };
    await auditLogsCollection.createIndex({ at: -1 }).catch(() => {});
    const getResultPublishEntries = async () => {
      try {
        const doc = await appSettingsCollection.findOne({ _id: "result-publish" });
        return doc?.entries || {};
      } catch { return {}; }
    };

    // একই studentId দুইবার যাতে না থাকে
    await studentsCollection.createIndex(
      { studentId: 1 },
      { unique: true }
    );

    // student-info-তেও একই studentId দুইবার থাকবে না
    await studentInfoCollection.createIndex(
      { studentId: 1 },
      { unique: true }
    );

    // studentPins-এও একই studentId দুইবার থাকবে না
    await studentPinsCollection.createIndex(
      { studentId: 1 },
      { unique: true }
    );

    // Duplicate result খোঁজা দ্রুত করার জন্য (unique নয়)
    await resultsCollection.createIndex({
      studentId: 1,
      academicYear: 1,
      examName: 1,
    });

    // পুরনো হাইফেনসহ ID canonical রূপে রূপান্তর
    // (idempotent; route চালুর আগেই শেষ হয়)
    await migrateStudentIds(studentsCollection, "students", {
      unique: true,
    });
    await migrateStudentIds(
      studentInfoCollection,
      "student-info",
      { unique: true }
    );
    await migrateStudentIds(resultsCollection, "results");

    console.log("MongoDB Connected Successfully!");

    // ---------- Students (Registry) ----------

    // POST: Bulk Add Students
    app.post("/students/bulk", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        if (!Array.isArray(req.body)) {
          return res.status(400).send({
            message: "JSON array পাঠাতে হবে",
          });
        }

        if (req.body.length > BULK_LIMIT) {
          return res.status(400).send({
            message: `একবারে সর্বোচ্চ ${BULK_LIMIT}টি শিক্ষার্থী পাঠানো যাবে`,
          });
        }

        const ids = req.body
          .map((item) => normalizeStudentId(item?.studentId))
          .filter(Boolean);

        const existingStudents = await studentsCollection
          .find({ studentId: { $in: ids } })
          .toArray();

        // studentId -> registry-তে থাকা শিক্ষার্থী (batch-এর ভেতরেরটাও)
        const knownById = new Map(
          existingStudents.map((student) => [
            student.studentId,
            student,
          ])
        );

        const toInsert = [];
        const skipped = [];

        for (const item of req.body) {
          const studentId = normalizeStudentId(item?.studentId);
          const name = normalizeName(item?.name);

          if (isStudentIdTooLong(item?.studentId)) {
            skipped.push({
              studentId: String(item.studentId),
              name: name || null,
              reason: STUDENT_ID_TOO_LONG_MESSAGE,
            });
            continue;
          }
          if (!studentId || !name) {
            skipped.push({
              studentId: studentId || null,
              name: name || null,
              reason: "studentId ও name দুটোই দরকার",
            });
            continue;
          }

          const existing = knownById.get(studentId);

          if (existing) {
            skipped.push({
              studentId,
              name,
              reason:
                normalizeName(existing.name) === name
                  ? "এই আইডির শিক্ষার্থী ইতিমধ্যে রয়েছে"
                  : idConflictMessage(existing.name),
              existingName: existing.name,
            });
            continue;
          }

          const doc = buildStudentDoc(item);
          toInsert.push({ ...doc, ...auditFields(req) });
          knownById.set(studentId, doc);
        }

        let insertedCount = 0;
        if (toInsert.length > 0) {
          const result = await studentsCollection.insertMany(
            toInsert,
            { ordered: false }
          );
          insertedCount = result.insertedCount;
        }

        res.status(insertedCount > 0 ? 201 : 200).send({
          message: "Bulk student import সম্পন্ন হয়েছে",
          insertedCount,
          skippedCount: skipped.length,
          skipped,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // GET: All Students
    app.get("/students", async (req, res) => {
      try {
        const students = await studentsCollection
          .find()
          .sort({ studentId: 1 })
          .toArray();

        res.send(students);
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // GET: Single Student
    app.get("/students/:studentId", async (req, res) => {
      try {
        if (isStudentIdTooLong(req.params.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(
          req.params.studentId
        );

        const student = await studentsCollection.findOne({
          studentId,
        });

        if (!student) {
          return res.status(404).send({
            message: "শিক্ষার্থী পাওয়া যায়নি",
          });
        }

        res.send(student);
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // POST: Add New Student
    app.post("/students", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        if (isStudentIdTooLong(req.body?.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(req.body.studentId);
        const name = normalizeName(req.body.name);

        if (!studentId || !name) {
          return res.status(400).send({
            message: "studentId ও name দুটোই দরকার",
          });
        }

        const existing = await studentsCollection.findOne({
          studentId,
        });

        if (existing) {
          if (normalizeName(existing.name) !== name) {
            return res.status(409).send({
              message: idConflictMessage(existing.name),
              existing,
            });
          }

          // একই ID + একই নাম: আগেরটাই ফেরত
          return res.status(200).send({
            message: "এই আইডির শিক্ষার্থী ইতিমধ্যে রয়েছে",
            student: existing,
          });
        }

        const doc = buildStudentDoc(req.body);

        try {
          await studentsCollection.insertOne(doc);
        } catch (error) {
          // একই সময়ে অন্য request একই ID তৈরি করে ফেললে
          if (error.code === 11000) {
            const raced = await studentsCollection.findOne({
              studentId,
            });
            if (
              raced &&
              normalizeName(raced.name) !== name
            ) {
              return res.status(409).send({
                message: idConflictMessage(raced.name),
                existing: raced,
              });
            }
            return res.status(200).send({
              message: "এই আইডির শিক্ষার্থী ইতিমধ্যে রয়েছে",
              student: raced,
            });
          }
          throw error;
        }

        res.status(201).send({
          message: "শিক্ষার্থী যোগ করা হয়েছে",
          student: doc,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // PATCH: Update Student
    app.patch("/students/:studentId", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        if (
          isStudentIdTooLong(req.params.studentId) ||
          isStudentIdTooLong(req.body?.studentId)
        ) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(
          req.params.studentId
        );

        const existing = await studentsCollection.findOne({
          studentId,
        });

        if (!existing) {
          return res.status(404).send({
            message: "শিক্ষার্থী পাওয়া যায়নি",
          });
        }

        // studentId/_id/createdAt বদলানো যাবে না
        const updates = {};
        if (req.body.name !== undefined) {
          updates.name = normalizeName(req.body.name);
        }
        if (req.body.fatherName !== undefined) {
          updates.fatherName = req.body.fatherName;
        }
        if (req.body.motherName !== undefined) {
          updates.motherName = req.body.motherName;
        }
        if (req.body.gender !== undefined) {
          updates.gender = req.body.gender;
        }
        if (req.body.admissionYear !== undefined) {
          updates.admissionYear = normalizeYear(
            req.body.admissionYear
          );
        }

        if (Object.keys(updates).length > 0) {
          await studentsCollection.updateOne(
            { studentId },
            { $set: updates }
          );
        }

        const updated = await studentsCollection.findOne({
          studentId,
        });

        if (Object.keys(updates).length > 0) await notify(req, { type: "student-info", title: "শিক্ষার্থীর তথ্য হালনাগাদ হয়েছে", body: updated.name || "", href: "/student-info", roles: ["admin", "teacher"] });
        res.send({
          message: "শিক্ষার্থীর তথ্য হালনাগাদ করা হয়েছে",
          student: updated,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // DELETE: Remove Student (তার Result মুছে যায় না)
    app.delete("/students/:studentId", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        if (isStudentIdTooLong(req.params.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(
          req.params.studentId
        );

        const result = await studentsCollection.deleteOne({
          studentId,
        });

        if (result.deletedCount === 0) {
          return res.status(404).send({
            message: "শিক্ষার্থী পাওয়া যায়নি",
          });
        }

        res.send({
          message: "শিক্ষার্থী মুছে ফেলা হয়েছে",
          deletedCount: result.deletedCount,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });


    // ---------- Student Info ----------

    // POST: Bulk Add/Update Student Info
    // একই ID + একই নাম আগে থাকলে দেওয়া field গুলো merge হয়;
    // অন্য নামে থাকলে বা batch-এর ভেতরে duplicate হলে skip হয়
    app.post("/student-info/bulk", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;

        if (!Array.isArray(req.body)) {
          return res.status(400).send({
            message: "JSON array পাঠাতে হবে",
          });
        }
        if (req.body.length > BULK_LIMIT) {
          return res.status(400).send({
            message: `একবারে সর্বোচ্চ ${BULK_LIMIT}টি শিক্ষার্থীর তথ্য পাঠানো যাবে`,
          });
        }

        const ids = req.body
          .map((item) => normalizeStudentId(item?.studentId))
          .filter(Boolean);

        const [existingInfos, existingStudents] =
          await Promise.all([
            studentInfoCollection
              .find({ studentId: { $in: ids } })
              .toArray(),
            studentsCollection
              .find({ studentId: { $in: ids } })
              .toArray(),
          ]);
        const infoById = new Map(
          existingInfos.map((doc) => [doc.studentId, doc])
        );
        const registryById = new Map(
          existingStudents.map((doc) => [doc.studentId, doc])
        );

        const seenInBatch = new Set();
        const toInsert = [];
        const toUpdate = [];
        const skipped = [];

        for (const item of req.body) {
          const studentId = normalizeStudentId(item?.studentId);
          const name = normalizeName(item?.name);

          if (isStudentIdTooLong(item?.studentId)) {
            skipped.push({
              studentId: String(item.studentId),
              name: name || null,
              reason: STUDENT_ID_TOO_LONG_MESSAGE,
            });
            continue;
          }
          if (!studentId || !name) {
            skipped.push({
              studentId: studentId || null,
              name: name || null,
              reason: "studentId ও name দুটোই দরকার",
            });
            continue;
          }
          if (!isValidStatus(item.status)) {
            skipped.push({
              studentId,
              name,
              reason:
                STUDENT_STATUS_ERROR,
            });
            continue;
          }
          const bulkMobileErr =
            mobileFieldError(item.fatherMobile) ||
            mobileFieldError(item.motherMobile);
          if (bulkMobileErr) {
            skipped.push({ studentId, name, reason: bulkMobileErr });
            continue;
          }
          const bulkPhotoErr = photoFieldError(item.photo);
          if (bulkPhotoErr) {
            skipped.push({ studentId, name, reason: bulkPhotoErr });
            continue;
          }
          if (seenInBatch.has(studentId)) {
            skipped.push({
              studentId,
              name,
              reason: "একই আইডি এই তালিকায় একাধিকবার আছে",
            });
            continue;
          }
          seenInBatch.add(studentId);

          const existingInfo = infoById.get(studentId);
          const existingRegistry = registryById.get(studentId);
          const conflictName =
            existingInfo &&
            normalizeName(existingInfo.name) !== name
              ? existingInfo.name
              : existingRegistry &&
                  normalizeName(existingRegistry.name) !== name
                ? existingRegistry.name
                : null;

          if (conflictName) {
            skipped.push({
              studentId,
              name,
              reason: idConflictMessage(conflictName),
              existingName: conflictName,
            });
            continue;
          }

          const fields = extractStudentInfoFields(item);
          if (existingInfo) {
            toUpdate.push({
              studentId,
              fields: { ...fields, updatedAt: new Date(), ...auditFields(req) },
              merged: { ...existingInfo, ...fields },
            });
          } else {
            const now = new Date();
            const doc = {
              studentId,
              status: "active",
              ...fields,
              createdAt: now,
              updatedAt: now,
              ...auditFields(req),
            };
            if (doc.admissionYear === undefined) {
              const admissionYear =
                parseAdmissionYear(studentId);
              if (admissionYear !== undefined) {
                doc.admissionYear = admissionYear;
              }
            }
            toInsert.push(doc);
          }
        }

        let insertedCount = 0;
        if (toInsert.length > 0) {
          const result = await studentInfoCollection.insertMany(
            toInsert,
            { ordered: false }
          );
          insertedCount = result.insertedCount;
        }

        let updatedCount = 0;
        if (toUpdate.length > 0) {
          const result = await studentInfoCollection.bulkWrite(
            toUpdate.map((item) => ({
              updateOne: {
                filter: { studentId: item.studentId },
                update: { $set: item.fields },
              },
            })),
            { ordered: false }
          );
          updatedCount = result.modifiedCount;
        }

        await saveYearHistoryEntries(studentYearHistoryCollection, [
          ...toInsert.map((doc) => yearHistoryEntry(doc, { source: "bulk-import" })),
          ...toUpdate.map((item) => yearHistoryEntry(item.merged, { source: "bulk-import" })),
        ]);

        // Registry sync (নতুন + হালনাগাদ সবার জন্য)
        for (const doc of toInsert) {
          await syncRegistryFromInfo(studentsCollection, doc);
        }
        for (const item of toUpdate) {
          await syncRegistryFromInfo(
            studentsCollection,
            item.merged
          );
        }

        await logAudit(auditLogsCollection, req, { type: "student-info", action: "bulk-import", studentId: null, name: null, detail: `Excel আমদানি: নতুন ${insertedCount}, হালনাগাদ ${updatedCount}` });
        await notify(req, { type: "student-info", title: "শিক্ষার্থীদের তথ্য হালনাগাদ হয়েছে", body: `Excel আমদানি: নতুন ${insertedCount} জন, হালনাগাদ ${updatedCount} জন`, href: "/student-info", roles: ["admin", "teacher"] });
        res
          .status(insertedCount > 0 ? 201 : 200)
          .send({
            message: "Bulk student-info import সম্পন্ন হয়েছে",
            insertedCount,
            updatedCount,
            skippedCount: skipped.length,
            skipped,
          });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // GET: Promotion Preview
    // ?toYear=2027 (চাইলে &fromYear=2026) — active শিক্ষার্থীদের
    // প্রস্তাবিত নতুন শ্রেণি; পঞ্চম শ্রেণি -> পঞ্চম শ্রেণি সমাপ্ত
    app.get(
      "/student-info/promote/preview",
      async (req, res) => {
        try {
          const toYear = normalizeYear(req.query.toYear);
          if (typeof toYear !== "number") {
            return res.status(400).send({
              message: "toYear দরকার (যেমন ?toYear=2027)",
            });
          }
          const fromYear =
            req.query.fromYear !== undefined
              ? normalizeYear(req.query.fromYear)
              : undefined;

          const activeStudents = await studentInfoCollection
            .find({ status: { $in: [...CURRENT_STUDENT_STATUSES, null] } })
            .sort({ studentId: 1 })
            .toArray();

          const eligible = activeStudents.filter((student) => {
            if (fromYear !== undefined) {
              return (
                normalizeYear(student.academicYear) === fromYear
              );
            }
            // ইতিমধ্যে toYear-এ থাকলে আবার প্রমোশন নয়
            return (
              student.academicYear === undefined ||
              normalizeYear(student.academicYear) < toYear
            );
          });

          const changes = eligible.map((student) => {
            const index = classIndexOf(student.currentClass);
            const base = {
              studentId: student.studentId,
              name: student.name,
              fromClass: student.currentClass ?? null,
              currentSection: student.currentSection ?? null,
              currentRoll: student.currentRoll ?? null,
              academicYear: toYear,
            };
            if (index === -1) {
              return {
                ...base,
                currentClass: student.currentClass ?? null,
                status: "active",
                warning: "শ্রেণি চেনা যায়নি, হাতে ঠিক করুন",
              };
            }
            if (index === CLASS_NAMES.length - 1) {
              return {
                ...base,
                currentClass: student.currentClass,
                status: "completed",
              };
            }
            return {
              ...base,
              currentClass: CLASS_NAMES[index + 1],
              status: "promoted",
            };
          });

          res.send({
            toYear,
            fromYear: fromYear ?? null,
            count: changes.length,
            graduatedCount: changes.filter(
              (change) => change.status === "completed"
            ).length,
            changes,
          });
        } catch (error) {
          res.status(500).send({ message: error.message });
        }
      }
    );

    // POST: Apply Promotion
    // Body: { fromYear, toYear, changes: [{ studentId,
    //   currentClass, currentSection, currentRoll, status }] }
    // Active শিক্ষার্থীদের মধ্যে একই class+section+roll duplicate
    // হলে 409, কিছুই প্রয়োগ হয় না
    app.post("/student-info/promote", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;

        const fromYear = normalizeYear(req.body?.fromYear);
        const toYear = normalizeYear(req.body?.toYear);
        const changes = req.body?.changes;

        if (typeof toYear !== "number") {
          return res.status(400).send({
            message: "toYear দরকার (যেমন 2027)",
          });
        }
        if (!Array.isArray(changes) || changes.length === 0) {
          return res.status(400).send({
            message: "changes array পাঠাতে হবে",
          });
        }
        if (changes.length > BULK_LIMIT) {
          return res.status(400).send({
            message: `একবারে সর্বোচ্চ ${BULK_LIMIT}টি পরিবর্তন পাঠানো যাবে`,
          });
        }

        const allStudents = await studentInfoCollection
          .find()
          .toArray();
        const byId = new Map(
          allStudents.map((doc) => [doc.studentId, doc])
        );

        const seenChangeIds = new Set();
        const unknownIds = [];
        const prepared = [];

        for (const change of changes) {
          if (isStudentIdTooLong(change?.studentId)) {
            return res.status(400).send({
              message: STUDENT_ID_TOO_LONG_MESSAGE,
              studentId: String(change.studentId),
            });
          }
          const studentId = normalizeStudentId(
            change?.studentId
          );
          if (!studentId || seenChangeIds.has(studentId)) {
            return res.status(400).send({
              message:
                "changes-এ প্রতিটি studentId একবারই থাকতে হবে",
              studentId: studentId || null,
            });
          }
          seenChangeIds.add(studentId);

          const existing = byId.get(studentId);
          if (!existing) {
            unknownIds.push(studentId);
            continue;
          }
          if (!isValidStatus(change.status)) {
            return res.status(400).send({
              message:
                STUDENT_STATUS_ERROR,
              studentId,
            });
          }

          const fields = { academicYear: toYear };
          if (change.currentClass !== undefined) {
            fields.currentClass = normalizeClassName(
              change.currentClass
            );
          }
          if (change.currentSection !== undefined) {
            fields.currentSection = normalizeSection(
              change.currentSection
            );
          }
          if (change.currentRoll !== undefined) {
            fields.currentRoll = coerceNumber(
              change.currentRoll
            );
          }
          {
            const requested = normalizeStudentStatus(change.status);
            if (requested === "completed" || requested === "left") {
              fields.status = requested;
            } else {
              const oldIdx = classIndexOf(existing.currentClass);
              const newIdx = classIndexOf(fields.currentClass ?? existing.currentClass);
              fields.status =
                oldIdx >= 0 && newIdx > oldIdx ? "promoted"
                : oldIdx >= 0 && newIdx === oldIdx ? "repeat"
                : requested || "active";
            }
          }
          prepared.push({ studentId, existing, fields });
        }

        if (unknownIds.length > 0) {
          return res.status(400).send({
            message: "কিছু studentId পাওয়া যায়নি, কিছুই প্রয়োগ হয়নি",
            unknownIds,
          });
        }

        // পরিবর্তনের পরের অবস্থায় duplicate class+section+roll যাচাই
        const finalById = new Map(
          allStudents.map((doc) => [doc.studentId, { ...doc }])
        );
        for (const item of prepared) {
          Object.assign(finalById.get(item.studentId), item.fields);
        }

        const rollGroups = new Map();
        for (const doc of finalById.values()) {
          if (!isCurrentStudentStatus(doc.status)) continue;
          // শুধু নতুন শিক্ষাবর্ষের শিক্ষার্থীদের মধ্যে রোল মিল যাচাই;
          // আগের বছরের (এখনো প্রমোশন হয়নি) শিক্ষার্থী বাধা হবে না,
          // যাতে শ্রেণি/শাখাভিত্তিক আলাদা প্রমোশন দেওয়া যায়
          if (normalizeYear(doc.academicYear) !== toYear) continue;
          if (
            doc.currentClass === undefined ||
            doc.currentClass === null ||
            doc.currentClass === "" ||
            doc.currentRoll === undefined ||
            doc.currentRoll === null ||
            doc.currentRoll === ""
          ) {
            continue;
          }
          const key = [
            normalizeClassName(doc.currentClass),
            normalizeSection(doc.currentSection),
            String(coerceNumber(doc.currentRoll)),
          ].join("|");
          if (!rollGroups.has(key)) rollGroups.set(key, []);
          rollGroups.get(key).push(doc);
        }

        const conflicts = [...rollGroups.values()]
          .filter((group) => group.length > 1)
          .map((group) => ({
            currentClass: group[0].currentClass,
            currentSection: group[0].currentSection,
            currentRoll: group[0].currentRoll,
            students: group.map((doc) => ({
              studentId: doc.studentId,
              name: doc.name,
            })),
          }));

        if (conflicts.length > 0) {
          return res.status(409).send({
            message:
              "একই শ্রেণি, শাখা ও রোলে একাধিক শিক্ষার্থী হয়ে যাচ্ছে, কিছুই প্রয়োগ হয়নি",
            conflicts,
          });
        }

        // ইতিমধ্যে নতুন শিক্ষাবর্ষে থাকলে আবার প্রমোশন নয় — বাদ (skip)
        const skippedAlready = prepared.filter(
          (item) =>
            normalizeYear(item.existing.academicYear) >= toYear
        );
        const toApply = prepared.filter(
          (item) =>
            !(normalizeYear(item.existing.academicYear) >= toYear)
        );
        if (toApply.length === 0) {
          return res.status(409).send({
            message:
              "সবাই ইতিমধ্যে এই শিক্ষাবর্ষে প্রমোশন পেয়েছে, আবার প্রমোশন দেওয়া হয়নি। প্রয়োজনে শিক্ষার্থীর তথ্য সম্পাদনা করে ঠিক করুন।",
            skippedCount: skippedAlready.length,
            skippedIds: skippedAlready.map((i) => i.studentId),
          });
        }

        // প্রয়োগের আগের snapshot (undo-র জন্য)
        const snapshot = toApply.map((item) => item.existing);
        const logResult =
          await promotionLogsCollection.insertOne({
            createdAt: new Date(),
            fromYear:
              typeof fromYear === "number" ? fromYear : null,
            toYear,
            changeCount: toApply.length,
            mode:
              typeof req.body?.mode === "string"
                ? req.body.mode.slice(0, 40)
                : "all",
            scope:
              typeof req.body?.scope === "string"
                ? req.body.scope.slice(0, 80)
                : "",
            snapshot,
            undone: false,
          });

        const now = new Date();
        await studentInfoCollection.bulkWrite(
          toApply.map((item) => ({
            updateOne: {
              filter: { studentId: item.studentId },
              update: {
                $set: { ...item.fields, updatedAt: now },
              },
            },
          })),
          { ordered: false }
        );

        await saveYearHistoryEntries(studentYearHistoryCollection, [
          ...toApply.map((item) =>
            yearHistoryEntry(item.existing, {
              academicYear: normalizeYear(item.existing.academicYear) ?? fromYear,
              source: "promotion-snapshot",
            })
          ),
          ...toApply.map((item) =>
            yearHistoryEntry({ ...item.existing, ...item.fields }, { source: "promotion" })
          ),
        ]);

        await notify(req, { type: "student-info", title: "শিক্ষার্থীদের প্রমোশন হয়েছে", body: `${toApply.length} জন শিক্ষার্থী`, href: "/student-info", roles: ["admin", "teacher"] });
        res.send({
          message: "প্রমোশন সম্পন্ন হয়েছে",
          promotedCount: toApply.filter(
            (item) =>
              isCurrentStudentStatus(item.fields.status ?? item.existing.status)
          ).length,
          graduatedCount: toApply.filter(
            (item) => item.fields.status === "completed"
          ).length,
          changedCount: toApply.length,
          skippedCount: skippedAlready.length,
          skippedIds: skippedAlready.map((i) => i.studentId),
          toYear,
          logId: logResult.insertedId,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // GET: Promotion History (snapshot ছাড়া, Admin key লাগবে)
    app.get("/student-info/promote/history", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const logs = await promotionLogsCollection
          .find({}, { projection: { snapshot: 0 } })
          .sort({ createdAt: -1 })
          .limit(50)
          .toArray();
        res.send({ success: true, history: logs });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // POST: Undo Last Promotion (শেষ snapshot ফিরিয়ে আনা)
    app.post("/student-info/promote/undo", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;

        const log = await promotionLogsCollection.findOne(
          { undone: { $ne: true } },
          { sort: { createdAt: -1 } }
        );

        if (!log) {
          return res.status(404).send({
            message: "ফিরিয়ে আনার মতো কোনো প্রমোশন নেই",
          });
        }

        let restoredCount = 0;
        let missingCount = 0;
        for (const doc of log.snapshot || []) {
          // পুরনো snapshot-এ হাইফেনসহ ID থাকতে পারে
          const restoredDoc = {
            ...doc,
            studentId:
              normalizeStudentId(doc.studentId) ?? doc.studentId,
          };
          const result = await studentInfoCollection.replaceOne(
            { studentId: restoredDoc.studentId },
            restoredDoc
          );
          if (result.matchedCount > 0) {
            restoredCount += 1;
          } else {
            missingCount += 1;
          }
        }

        await saveYearHistoryEntries(
          studentYearHistoryCollection,
          (log.snapshot || []).map((doc) =>
            yearHistoryEntry(doc, { source: "promotion-undo" })
          )
        );
        if (typeof normalizeYear(log.toYear) === "number") {
          await studentYearHistoryCollection.deleteMany({
            academicYear: normalizeYear(log.toYear),
            studentId: {
              $in: (log.snapshot || [])
                .map((doc) => normalizeStudentId(doc.studentId))
                .filter(Boolean),
            },
            source: "promotion",
          }).catch(() => {});
        }

        await promotionLogsCollection.updateOne(
          { _id: log._id },
          { $set: { undone: true, undoneAt: new Date() } }
        );

        await notify(req, { type: "student-info", title: "প্রমোশন ফিরিয়ে আনা হয়েছে", body: `${restoredCount} জন শিক্ষার্থী`, href: "/student-info", roles: ["admin", "teacher"] });
        res.send({
          message: "শেষ প্রমোশন ফিরিয়ে আনা হয়েছে",
          restoredCount,
          missingCount,
          toYear: log.toYear,
          logId: log._id,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });


    // GET: শিক্ষাবর্ষভিত্তিক তালিকা ?year=2026
    // ওই বছরের শ্রেণি/শাখা/রোল/অবস্থা; private field শুধু admin key-তে
    app.get("/student-info/year-history", async (req, res) => {
      try {
        const year = normalizeYear(req.query.year ?? req.query.academicYear);
        if (typeof year !== "number") {
          return res.status(400).send({ message: "year দরকার (যেমন ?year=2026)" });
        }
        const { byId } = await backfillYearHistory(year, {
          studentInfoCollection,
          studentYearHistoryCollection,
          promotionLogsCollection,
          resultsCollection,
        });
        const entries = await studentYearHistoryCollection
          .find({ academicYear: year })
          .toArray();
        const students = entries
          .filter((entry) => byId.has(entry.studentId))
          .map((entry) => {
            const base = sanitizeStudentInfo(byId.get(entry.studentId), req);
            return {
              ...base,
              currentClass: entry.currentClass,
              currentSection: entry.currentSection,
              currentRoll: entry.currentRoll,
              status: entry.status,
              academicYear: year,
              historyReconstructed: entry.reconstructed === true,
              historySource: entry.source || null,
            };
          });
        students.sort((a, b) => {
          const classDiff = allClassIndexOf(a.currentClass) - allClassIndexOf(b.currentClass);
          if (classDiff !== 0) return classDiff;
          const sectionDiff = String(a.currentSection || "").localeCompare(String(b.currentSection || ""));
          if (sectionDiff !== 0) return sectionDiff;
          const rollDiff = (Number(a.currentRoll) || 0) - (Number(b.currentRoll) || 0);
          if (rollDiff !== 0) return rollDiff;
          return String(a.studentId).localeCompare(String(b.studentId));
        });
        res.send({
          success: true,
          year,
          count: students.length,
          currentCount: students.filter((s) => isCurrentStudentStatus(s.status)).length,
          reconstructedCount: students.filter((s) => s.historyReconstructed).length,
          students,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // GET: শিক্ষাবর্ষভিত্তিক শ্রেণি/লিঙ্গ পরিসংখ্যান ?from=2026&to=2030
    // year-history থেকে; শুধু সংখ্যা যায়, কোনো ব্যক্তিগত তথ্য নয়।
    // পঞ্চম শ্রেণি সমাপ্ত ও অন্যত্র চলে গেছে বাদে বর্তমান শিক্ষার্থী ধরা হয়,
    // তাই ২০২৬-এ ৫০৪ ও প্রমোশনের পর ২০২৭-এ ৩৯৮ আসবে।
    app.get("/student-info/year-stats", async (req, res) => {
      try {
        const from = normalizeYear(req.query.from) ?? 2026;
        const to = normalizeYear(req.query.to) ?? 2030;
        if (
          typeof from !== "number" ||
          typeof to !== "number" ||
          to < from ||
          to - from > 10
        ) {
          return res
            .status(400)
            .send({ message: "from/to ঠিকমতো দিন (যেমন ?from=2026&to=2030)" });
        }
        const genderOf = (value) => {
          const gender = String(value || "").trim().toLowerCase();
          if (["ছেলে", "ছাত্র", "male", "boy", "m"].includes(gender)) return "boys";
          if (["মেয়ে", "মেয়ে", "ছাত্রী", "female", "girl", "f"].includes(gender))
            return "girls";
          return null;
        };
        const statsByYear = {};
        const totalsByYear = {};
        for (let year = from; year <= to; year++) {
          const { byId } = await backfillYearHistory(year, {
            studentInfoCollection,
            studentYearHistoryCollection,
            promotionLogsCollection,
            resultsCollection,
          });
          const entries = await studentYearHistoryCollection
            .find({ academicYear: year })
            .toArray();
          const stats = ALL_CLASS_NAMES.map((cls) => ({
            class: cls,
            boys: 0,
            girls: 0,
            total: 0,
          }));
          const byClass = new Map(stats.map((s) => [s.class, s]));
          for (const entry of entries) {
            const base = byId.get(entry.studentId);
            if (!base || !isCurrentStudentStatus(entry.status)) continue;
            const row = byClass.get(normalizeClassName(entry.currentClass));
            if (!row) continue;
            row.total += 1;
            const gender = genderOf(base.gender);
            if (gender) row[gender] += 1;
          }
          statsByYear[year] = stats;
          totalsByYear[year] = stats.reduce((sum, s) => sum + s.total, 0);
        }
        res.send({ success: true, from, to, statsByYear, totalsByYear });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // GET: All Student Info
    // Filters: ?class=&section=&status=&year=
    // (currentClass/currentSection/academicYear নামেও চলবে)
    app.get("/student-info", async (req, res) => {
      try {
        const query = {};
        const classFilter =
          req.query.class ?? req.query.currentClass;
        if (classFilter !== undefined) {
          query.currentClass = normalizeClassName(classFilter);
        }
        const sectionFilter =
          req.query.section ?? req.query.currentSection;
        if (sectionFilter !== undefined) {
          query.currentSection = normalizeSection(sectionFilter);
        }
        if (req.query.status !== undefined) {
          const normalized = normalizeStudentStatus(req.query.status);
          query.status =
            normalized === "completed"
              ? { $in: ["completed", "graduated"] }
              : normalized ?? req.query.status;
        }
        const yearFilter =
          req.query.year ?? req.query.academicYear;
        if (yearFilter !== undefined) {
          const year = normalizeYear(yearFilter);
          query.academicYear = { $in: [year, String(year)] };
        }

        const students = await studentInfoCollection
          .find(query)
          .toArray();

        students.sort((a, b) => {
          const classDiff =
            classIndexOf(a.currentClass) -
            classIndexOf(b.currentClass);
          if (classDiff !== 0) return classDiff;
          const sectionDiff = String(
            a.currentSection || ""
          ).localeCompare(String(b.currentSection || ""));
          if (sectionDiff !== 0) return sectionDiff;
          const rollDiff =
            (Number(a.currentRoll) || 0) -
            (Number(b.currentRoll) || 0);
          if (rollDiff !== 0) return rollDiff;
          return String(a.studentId).localeCompare(
            String(b.studentId)
          );
        });

        res.send(
          students.map((doc) => sanitizeStudentInfo(doc, req))
        );
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // GET: Single Student Info
    // GET: পরের অটো আইডি (ভর্তির বছর অনুযায়ী) — শুধু admin key
    app.get("/student-info/next-id", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const year =
          validAdmissionYear(req.query.year) ??
          new Date().getFullYear();
        const next = await computeNextStudentId(
          studentInfoCollection,
          studentsCollection,
          year
        );
        if (!next) {
          return res.status(400).send({
            message: "এই বছরের আইডির ক্রমিক শেষ হয়ে গেছে",
          });
        }
        res.send({ success: true, ...next });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.get("/student-info/:studentId", async (req, res) => {
      try {
        if (isStudentIdTooLong(req.params.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(
          req.params.studentId
        );
        const student = await studentInfoCollection.findOne({
          studentId,
        });
        if (!student) {
          return res.status(404).send({
            message: "শিক্ষার্থীর তথ্য পাওয়া যায়নি",
          });
        }
        res.send(sanitizeStudentInfo(student, req));
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // POST: Add Student Info
    // একই ID + একই নাম আগে থাকলে দেওয়া তথ্য merge হয়ে হালনাগাদ হয়
    // (যেমন result থেকে তৈরি minimal record পূরণ করা);
    // অন্য নামে থাকলে 409
    app.post("/student-info", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;

        if (isStudentIdTooLong(req.body?.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        let studentId = normalizeStudentId(req.body?.studentId);
        const name = normalizeName(req.body?.name);
        // আইডি না দিলে অটো আইডি: ভর্তির বছর (না থাকলে শিক্ষাবর্ষ,
        // তাও না থাকলে চলতি বছর) + পরের ক্রমিক
        const autoId = !studentId;
        const autoYear =
          validAdmissionYear(req.body?.admissionYear) ??
          validAdmissionYear(req.body?.academicYear) ??
          new Date().getFullYear();
        if (autoId && name) {
          const next = await computeNextStudentId(
            studentInfoCollection,
            studentsCollection,
            autoYear
          );
          if (!next) {
            return res.status(400).send({
              message: "এই বছরের আইডির ক্রমিক শেষ হয়ে গেছে",
            });
          }
          studentId = next.studentId;
        }

        if (!studentId || !name) {
          return res.status(400).send({
            message: "শিক্ষার্থীর নাম দেওয়া আবশ্যক",
          });
        }
        if (!isValidStatus(req.body.status)) {
          return res.status(400).send({
            message: STUDENT_STATUS_ERROR,
          });
        }
        const createMobileErr =
          mobileFieldError(req.body.fatherMobile) ||
          mobileFieldError(req.body.motherMobile);
        if (createMobileErr) {
          return res.status(400).send({ message: createMobileErr });
        }
        const createPhotoErr = photoFieldError(req.body.photo);
        if (createPhotoErr) {
          return res.status(400).send({ message: createPhotoErr });
        }

        const [existingInfo, existingRegistry] =
          await Promise.all([
            studentInfoCollection.findOne({ studentId }),
            studentsCollection.findOne({ studentId }),
          ]);

        const conflictName =
          existingInfo &&
          normalizeName(existingInfo.name) !== name
            ? existingInfo.name
            : existingRegistry &&
                normalizeName(existingRegistry.name) !== name
              ? existingRegistry.name
              : null;

        if (conflictName) {
          return res.status(409).send({
            message: idConflictMessage(conflictName),
            existingName: conflictName,
          });
        }

        const fields = extractStudentInfoFields(req.body);
        const now = new Date();

        if (existingInfo) {
          await studentInfoCollection.updateOne(
            { studentId },
            { $set: { ...fields, updatedAt: now, ...auditFields(req) } }
          );
          const updated = await studentInfoCollection.findOne({
            studentId,
          });
          await saveYearHistoryEntries(studentYearHistoryCollection, [
            yearHistoryEntry(existingInfo, { source: "edit-before" }),
            yearHistoryEntry(updated, { source: "edit" }),
          ]);
          await syncRegistryFromInfo(studentsCollection, updated);
          await logAudit(auditLogsCollection, req, { type: "student-info", action: "update", studentId, name: updated.name });
          await notify(req, { type: "student-info", title: "শিক্ষার্থীর তথ্য হালনাগাদ হয়েছে", body: updated.name || "", href: "/student-info", roles: ["admin", "teacher"] });
          return res.status(200).send({
            message: "শিক্ষার্থীর তথ্য হালনাগাদ করা হয়েছে",
            student: sanitizeStudentInfo(updated, req),
          });
        }

        const doc = {
          studentId,
          status: "active",
          ...fields,
          createdAt: now,
          updatedAt: now,
          ...auditFields(req),
        };
        if (doc.admissionYear === undefined) {
          const admissionYear = parseAdmissionYear(studentId);
          if (admissionYear !== undefined) {
            doc.admissionYear = admissionYear;
          }
        }

        // অটো আইডিতে একই সঙ্গে দুজন যোগ হলে পরের ক্রমিক নিয়ে আবার চেষ্টা
        for (let attempt = 0; ; attempt += 1) {
          try {
            await studentInfoCollection.insertOne(doc);
            break;
          } catch (error) {
            if (error.code !== 11000) throw error;
            if (autoId && attempt < 20) {
              const next = await computeNextStudentId(
                studentInfoCollection,
                studentsCollection,
                autoYear
              );
              if (!next) throw error;
              doc.studentId = next.studentId;
              studentId = next.studentId;
              continue;
            }
            const raced = await studentInfoCollection.findOne({
              studentId: doc.studentId,
            });
            if (raced && normalizeName(raced.name) !== name) {
              return res.status(409).send({
                message: idConflictMessage(raced.name),
                existingName: raced.name,
              });
            }
            return res.status(200).send({
              message: "এই আইডির শিক্ষার্থী ইতিমধ্যে রয়েছে",
              student: sanitizeStudentInfo(raced, req),
            });
          }
        }

        await saveYearHistoryEntries(studentYearHistoryCollection, [
          yearHistoryEntry(doc, { source: "new-student" }),
        ]);
        await syncRegistryFromInfo(studentsCollection, doc);
        await logAudit(auditLogsCollection, req, { type: "student-info", action: "create", studentId: doc.studentId, name: doc.name });

        await notify(req, { type: "student-info", title: "নতুন শিক্ষার্থীর তথ্য যোগ হয়েছে", body: doc.name || "", href: "/student-info", roles: ["admin", "teacher"] });
        res.status(201).send({
          message: "শিক্ষার্থীর তথ্য যোগ করা হয়েছে",
          student: sanitizeStudentInfo(doc, req),
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // PATCH: Update Student Info
    app.patch("/student-info/:studentId", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;

        if (
          isStudentIdTooLong(req.params.studentId) ||
          isStudentIdTooLong(req.body?.studentId)
        ) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(
          req.params.studentId
        );
        const existing = await studentInfoCollection.findOne({
          studentId,
        });
        if (!existing) {
          return res.status(404).send({
            message: "শিক্ষার্থীর তথ্য পাওয়া যায়নি",
          });
        }
        if (!isValidStatus(req.body?.status)) {
          return res.status(400).send({
            message: STUDENT_STATUS_ERROR,
          });
        }
        const patchMobileErr =
          mobileFieldError(req.body?.fatherMobile) ||
          mobileFieldError(req.body?.motherMobile);
        if (patchMobileErr) {
          return res.status(400).send({ message: patchMobileErr });
        }
        const patchPhotoErr = photoFieldError(req.body?.photo);
        if (patchPhotoErr) {
          return res.status(400).send({ message: patchPhotoErr });
        }

        const fields = extractStudentInfoFields(req.body || {});
        if (fields.name !== undefined && !fields.name) {
          return res.status(400).send({
            message: "name খালি রাখা যাবে না",
          });
        }

        // সম্পাদনা দিয়ে শিক্ষাবর্ষ এগিয়ে প্রমোশনের মতো পরিবর্তন হলেও
        // আগের অবস্থার snapshot রেখে দাও, যাতে প্রমোশন পেজ থেকে
        // "সর্বশেষ প্রমোশন বাতিল" দিয়ে ফিরিয়ে আনা যায়।
        const oldYear = normalizeYear(existing.academicYear);
        const newYear = normalizeYear(fields.academicYear);
        const promotionLikeEdit =
          typeof newYear === "number" &&
          typeof oldYear === "number" &&
          newYear > oldYear;
        if (promotionLikeEdit) {
          await promotionLogsCollection.insertOne({
            createdAt: new Date(),
            fromYear: oldYear,
            toYear: newYear,
            changeCount: 1,
            mode: "single",
            scope: existing.name || studentId,
            snapshot: [existing],
            undone: false,
          });
        }

        if (Object.keys(fields).length > 0) {
          await studentInfoCollection.updateOne(
            { studentId },
            { $set: { ...fields, updatedAt: new Date(), ...auditFields(req) } }
          );
        }

        const updated = await studentInfoCollection.findOne({
          studentId,
        });
        await saveYearHistoryEntries(studentYearHistoryCollection, [
          yearHistoryEntry(existing, { source: "edit-before" }),
          yearHistoryEntry(updated, { source: "edit" }),
        ]);
        await syncRegistryFromInfo(studentsCollection, updated);
        if (Object.keys(fields).length > 0) await logAudit(auditLogsCollection, req, { type: "student-info", action: "update", studentId, name: updated.name });
        if (Object.keys(fields).length > 0) await notify(req, { type: "student-info", title: "শিক্ষার্থীর তথ্য হালনাগাদ হয়েছে", body: updated.name || "", href: "/student-info", roles: ["admin", "teacher"] });

        res.send({
          message: "শিক্ষার্থীর তথ্য হালনাগাদ করা হয়েছে",
          student: sanitizeStudentInfo(updated, req),
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // DELETE: Remove Student Info
    // (শুধু তথ্য মোছে; result ও registry মোছে না)
    app.delete("/student-info/:studentId", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;

        if (isStudentIdTooLong(req.params.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const studentId = normalizeStudentId(
          req.params.studentId
        );
        const existingDoc = await studentInfoCollection.findOne({ studentId });
        const result = await studentInfoCollection.deleteOne({
          studentId,
        });
        if (result.deletedCount === 0) {
          return res.status(404).send({
            message: "শিক্ষার্থীর তথ্য পাওয়া যায়নি",
          });
        }
        await logAudit(auditLogsCollection, req, { type: "student-info", action: "delete", studentId, name: existingDoc?.name || null });
        await notify(req, { type: "student-info", title: "শিক্ষার্থীর তথ্য মুছে ফেলা হয়েছে", body: existingDoc?.name || "", href: "/student-info", roles: ["admin", "teacher"] });
        res.send({
          message: "শিক্ষার্থীর তথ্য মুছে ফেলা হয়েছে",
          deletedCount: result.deletedCount,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ---------- Results ----------

    // POST: Bulk Add Results
    app.post("/results/bulk", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        if (!Array.isArray(req.body)) {
          return res.status(400).send({
            message: "JSON array পাঠাতে হবে",
          });
        }

        if (req.body.length > BULK_LIMIT) {
          return res.status(400).send({
            message: `একবারে সর্বোচ্চ ${BULK_LIMIT}টি ফলাফল পাঠানো যাবে`,
          });
        }

        const docs = req.body.map((item) =>
          buildResultDoc(item || {})
        );

        const ids = [
          ...new Set(
            docs.map((doc) => doc.studentId).filter(Boolean)
          ),
        ];

        // Registry-তে আগে থেকে থাকা শিক্ষার্থী
        const existingStudents = await studentsCollection
          .find({ studentId: { $in: ids } })
          .toArray();
        const knownById = new Map(
          existingStudents.map((student) => [
            student.studentId,
            student,
          ])
        );

        // student-info-তে আগে থেকে থাকা শিক্ষার্থী (নাম যাচাইয়ের জন্য)
        const existingInfos = await studentInfoCollection
          .find({ studentId: { $in: ids } })
          .toArray();
        const infoById = new Map(
          existingInfos.map((doc) => [doc.studentId, doc])
        );

        // আগে থেকে থাকা Result (duplicate যাচাইয়ের জন্য)
        const existingResults = await resultsCollection
          .find(
            { studentId: { $in: ids } },
            {
              projection: {
                studentId: 1,
                academicYear: 1,
                examName: 1,
              },
            }
          )
          .toArray();

        const resultKey = (doc) =>
          [
            doc.studentId,
            String(normalizeYear(doc.academicYear)),
            doc.examName,
          ].join("|");

        const seenResultKeys = new Set(
          existingResults.map((doc) => resultKey(doc))
        );

        const toInsert = [];
        const newStudents = [];
        const skipped = [];

        for (const [index, doc] of docs.entries()) {
          const skipInfo = {
            studentId: doc.studentId || null,
            name: doc.name || null,
            academicYear: doc.academicYear ?? null,
            examName: doc.examName || null,
          };

          // ID দেওয়া থাকলে তা বৈধ হতে হবে (shorthand চলবে)
          const rawStudentId = req.body[index]?.studentId;
          if (isStudentIdTooLong(rawStudentId)) {
            skipped.push({
              ...skipInfo,
              studentId: String(rawStudentId),
              reason: STUDENT_ID_TOO_LONG_MESSAGE,
            });
            continue;
          }
          if (
            rawStudentId !== undefined &&
            rawStudentId !== null &&
            rawStudentId !== "" &&
            !doc.studentId
          ) {
            skipped.push({
              ...skipInfo,
              reason: "সঠিক শিক্ষার্থী আইডি দিন",
            });
            continue;
          }

          // নম্বর ০–১০০-এর বাইরে হলে বাদ
          const bulkMarksError = marksValidationError(
            req.body[index]?.subjects || {}
          );
          if (bulkMarksError) {
            skipped.push({ ...skipInfo, reason: bulkMarksError });
            continue;
          }

          // Registry/student-info-তে একই ID অন্য নামে থাকলে বাদ
          if (doc.studentId && doc.name) {
            const existingInfo = infoById.get(doc.studentId);
            if (
              existingInfo &&
              normalizeName(existingInfo.name) !==
                normalizeName(doc.name)
            ) {
              skipped.push({
                ...skipInfo,
                reason: idConflictMessage(existingInfo.name),
                existingName: existingInfo.name,
              });
              continue;
            }

            const existing = knownById.get(doc.studentId);

            if (
              existing &&
              normalizeName(existing.name) !==
                normalizeName(doc.name)
            ) {
              skipped.push({
                ...skipInfo,
                reason: idConflictMessage(existing.name),
                existingName: existing.name,
              });
              continue;
            }

            if (!existing) {
              // নতুন শিক্ষার্থী: registry-তে auto-create হবে
              const studentDoc = buildStudentDoc(doc);
              newStudents.push(studentDoc);
              knownById.set(doc.studentId, studentDoc);
            }
          }

          // একই শিক্ষার্থী + শিক্ষাবর্ষ + পরীক্ষা duplicate হলে বাদ
          if (doc.studentId) {
            const key = resultKey(doc);
            if (seenResultKeys.has(key)) {
              skipped.push({
                ...skipInfo,
                reason: duplicateResultMessage,
              });
              continue;
            }
            seenResultKeys.add(key);
          }

          toInsert.push(doc);
        }

        // নতুন শিক্ষার্থীদের registry-তে যোগ করা
        let studentsCreated = 0;
        if (newStudents.length > 0) {
          try {
            const studentResult =
              await studentsCollection.insertMany(newStudents, {
                ordered: false,
              });
            studentsCreated = studentResult.insertedCount;
          } catch (error) {
            // কোনো ID ইতিমধ্যে তৈরি হয়ে গেলে বাকিগুলো যোগ হয়
            studentsCreated =
              error.result?.insertedCount ?? studentsCreated;
            if (error.code !== 11000 && !error.writeErrors) {
              throw error;
            }
          }
        }

        let insertedCount = 0;
        if (toInsert.length > 0) {
          const result = await resultsCollection.insertMany(
            toInsert,
            { ordered: false }
          );
          insertedCount = result.insertedCount;
        }

        // প্রতিটি affected group-এর Position একবার করে হিসাব
        const groups = new Map();
        for (const doc of toInsert) {
          const groupKey = JSON.stringify([
            doc.className ?? null,
            doc.section ?? null,
            doc.examName ?? null,
            doc.academicYear ?? null,
          ]);
          if (!groups.has(groupKey)) {
            groups.set(groupKey, doc);
          }
        }
        for (const groupDoc of groups.values()) {
          await updatePositions(resultsCollection, groupDoc);
        }

        // যাদের student-info নেই, তাদের minimal record তৈরি
        await ensureMinimalStudentInfo(
          studentInfoCollection,
          toInsert,
          studentYearHistoryCollection
        );

        await logAudit(auditLogsCollection, req, { type: "result", action: "bulk-import", studentId: null, name: null, detail: `Excel আমদানি: ${insertedCount}টি ফলাফল` });
        await notify(req, { type: "result", title: "ফলাফল হালনাগাদ হয়েছে", body: `Excel আমদানি: ${insertedCount}টি ফলাফল`, href: "/results", roles: ["admin", "teacher"] });
        res.status(insertedCount > 0 ? 201 : 200).send({
          message: "Bulk result import সম্পন্ন হয়েছে",
          insertedCount,
          studentsCreated,
          skippedCount: skipped.length,
          skipped,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // DELETE: Bulk Remove Results by _id list
    // Body: { "ids": ["...", "..."] }
    app.delete("/results/bulk", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const ids = req.body?.ids;

        if (!Array.isArray(ids)) {
          return res.status(400).send({
            message: '{ "ids": [...] } আকারে পাঠাতে হবে',
          });
        }

        if (ids.length > BULK_LIMIT) {
          return res.status(400).send({
            message: `একবারে সর্বোচ্চ ${BULK_LIMIT}টি ফলাফল মোছা যাবে`,
          });
        }

        const validIds = [];
        const invalidIds = [];

        for (const id of ids) {
          if (ObjectId.isValid(id)) {
            validIds.push(new ObjectId(id));
          } else {
            invalidIds.push(id);
          }
        }

        // মোছার আগে affected group গুলো জেনে রাখা
        const toDelete = validIds.length
          ? await resultsCollection
              .find({ _id: { $in: validIds } })
              .toArray()
          : [];

        let deletedCount = 0;
        if (validIds.length > 0) {
          const result = await resultsCollection.deleteMany({
            _id: { $in: validIds },
          });
          deletedCount = result.deletedCount;
        }

        // বাকিদের Position আবার হিসাব
        const groups = new Map();
        for (const doc of toDelete) {
          const groupKey = JSON.stringify([
            doc.className ?? null,
            doc.section ?? null,
            doc.examName ?? null,
            doc.academicYear ?? null,
          ]);
          if (!groups.has(groupKey)) {
            groups.set(groupKey, doc);
          }
        }
        for (const groupDoc of groups.values()) {
          await updatePositions(resultsCollection, groupDoc);
        }

        await logAudit(auditLogsCollection, req, { type: "result", action: "bulk-delete", studentId: null, name: null, detail: `${deletedCount}টি ফলাফল মুছে ফেলা হয়েছে` });
        if (deletedCount > 0) await notify(req, { type: "result", title: "ফলাফল মুছে ফেলা হয়েছে", body: `${deletedCount}টি ফলাফল`, href: "/results", roles: ["admin", "teacher"] });
        res.send({
          message: "ফলাফল মুছে ফেলা হয়েছে",
          deletedCount,
          invalidIds,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // GET: All Results
    // Admin key থাকলে (শিক্ষক/Admin যাচাই) সব ফলাফল, published চিহ্নসহ;
    // না থাকলে শুধু প্রকাশিত ফলাফল — অপ্রকাশিত কখনো পাবলিক API-তে নয়।
    app.get("/results", async (req, res) => {
      try {
        const [results, entries] = await Promise.all([
          resultsCollection.find().toArray(),
          getResultPublishEntries(),
        ]);
        const annotated = results.map((r) => ({
          ...(isAdminRequest(req) ? r : stripAudit(r)),
          published: isResultPublished(r.academicYear, r.examName, entries),
        }));
        res.send(
          isAdminRequest(req)
            ? annotated
            : annotated.filter((r) => r.published)
        );
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // GET: Single Result
    app.get("/results/:id", async (req, res) => {
      try {
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({
            message: "Invalid Result ID",
          });
        }

        const result = await resultsCollection.findOne({
          _id: new ObjectId(id),
        });

        if (!result) {
          return res.status(404).send({
            message: "Result not found",
          });
        }

        const entries = await getResultPublishEntries();
        const published = isResultPublished(
          result.academicYear,
          result.examName,
          entries
        );
        if (!published && !isAdminRequest(req)) {
          return res.status(403).send({
            message: resultPublishMessage(
              result.academicYear,
              result.examName,
              entries
            ),
            unpublished: true,
          });
        }

        res.send({ ...(isAdminRequest(req) ? result : stripAudit(result)), published });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // POST: Add New Result
    app.post("/results", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        if (isStudentIdTooLong(req.body?.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }
        const marksError = marksValidationError(req.body?.subjects || {});
        if (marksError) {
          return res.status(400).send({ message: marksError });
        }
        const newResult = { ...buildResultDoc(req.body || {}), ...auditFields(req) };

        // ID দেওয়া থাকলে তা বৈধ হতে হবে (shorthand চলবে)
        if (
          req.body?.studentId !== undefined &&
          req.body?.studentId !== null &&
          req.body?.studentId !== "" &&
          !newResult.studentId
        ) {
          return res.status(400).send({
            message: "সঠিক শিক্ষার্থী আইডি দিন",
          });
        }

        // Registry যাচাই: একই ID অন্য নামে থাকলে আটকানো,
        // না থাকলে auto-create
        if (newResult.studentId && newResult.name) {
          const existingInfo =
            await studentInfoCollection.findOne({
              studentId: newResult.studentId,
            });

          if (
            existingInfo &&
            normalizeName(existingInfo.name) !==
              normalizeName(newResult.name)
          ) {
            return res.status(409).send({
              message: idConflictMessage(existingInfo.name),
              existingName: existingInfo.name,
            });
          }

          const existingStudent =
            await studentsCollection.findOne({
              studentId: newResult.studentId,
            });

          if (
            existingStudent &&
            normalizeName(existingStudent.name) !==
              normalizeName(newResult.name)
          ) {
            return res.status(409).send({
              message: idConflictMessage(existingStudent.name),
              existing: existingStudent,
            });
          }

          if (!existingStudent) {
            try {
              await studentsCollection.insertOne(
                buildStudentDoc(newResult)
              );
            } catch (error) {
              if (error.code !== 11000) {
                throw error;
              }
              // একই সময়ে তৈরি হয়ে গেলে নাম আবার যাচাই
              const raced = await studentsCollection.findOne({
                studentId: newResult.studentId,
              });
              if (
                raced &&
                normalizeName(raced.name) !==
                  normalizeName(newResult.name)
              ) {
                return res.status(409).send({
                  message: idConflictMessage(raced.name),
                  existing: raced,
                });
              }
            }
          }
        }

        // Duplicate result আটকানো:
        // একই studentId + academicYear + examName
        if (newResult.studentId) {
          const duplicate = await resultsCollection.findOne({
            studentId: newResult.studentId,
            academicYear: {
              $in: [
                newResult.academicYear,
                String(newResult.academicYear),
              ],
            },
            examName: newResult.examName,
          });

          if (duplicate) {
            return res.status(409).send({
              message: duplicateResultMessage,
              existing: duplicate,
            });
          }
        }

        const result = await resultsCollection.insertOne(
          newResult
        );

        // Update Position of All Students in Group
        const student = await resultsCollection.findOne({
          _id: result.insertedId,
        });

        await updatePositions(
          resultsCollection,
          student
        );

        const updatedResult = await resultsCollection.findOne({
          _id: result.insertedId,
        });

        // student-info না থাকলে minimal record তৈরি
        await ensureMinimalStudentInfo(studentInfoCollection, [
          newResult,
        ], studentYearHistoryCollection);

        await logAudit(auditLogsCollection, req, { type: "result", action: "create", studentId: newResult.studentId || null, name: newResult.name || null, detail: `${newResult.examName || ""} ${newResult.academicYear || ""}`.trim() });
        await notify(req, { type: "result", title: "নতুন ফলাফল যোগ হয়েছে", body: [newResult.name, newResult.examName].filter(Boolean).join(" — "), href: "/results/check", roles: ["admin", "teacher"], studentIds: [newResult.studentId] });
        res.status(201).send({
          message: "Result added successfully",
          result: updatedResult,
        });
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // PATCH: Update Result
    app.patch("/results/:id", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({
            message: "Invalid Result ID",
          });
        }

        if (isStudentIdTooLong(req.body?.studentId)) {
          return res.status(400).send({
            message: STUDENT_ID_TOO_LONG_MESSAGE,
          });
        }

        const query = {
          _id: new ObjectId(id),
        };

        // Find Existing Result
        const existingResult = await resultsCollection.findOne(
          query
        );

        if (!existingResult) {
          return res.status(404).send({
            message: "Result not found",
          });
        }

        const marksError = marksValidationError(req.body.subjects || {});
        if (marksError) {
          return res.status(400).send({ message: marksError });
        }

        // Merge Old and New Subject Marks
        // (বাংলা সংখ্যার নম্বর সংখ্যায় রূপান্তরিত হয়)
        const updatedSubjects = coerceSubjects({
          ...existingResult.subjects,
          ...(req.body.subjects || {}),
        });

        // Calculate Total Automatically
        const total = calculateTotal(updatedSubjects);

        // Do not accept manually submitted total/position
        // roll/fatherName/motherName/gender সহ বাকি field হালনাগাদ হয়
        const {
          subjects,
          total: ignoredTotal,
          position: ignoredPosition,
          _id,
          lastUpdatedBy: ignoredActor,
          lastUpdatedAt: ignoredActorAt,
          ...otherFields
        } = req.body;

        if (otherFields.academicYear !== undefined) {
          otherFields.academicYear = normalizeYear(
            otherFields.academicYear
          );
        }
        if (otherFields.roll !== undefined) {
          otherFields.roll = coerceNumber(otherFields.roll);
        }
        if (otherFields.studentId !== undefined) {
          const rawStudentId = otherFields.studentId;
          otherFields.studentId = normalizeStudentId(
            rawStudentId
          );
          // ID দেওয়া থাকলে তা বৈধ হতে হবে (shorthand চলবে)
          if (
            rawStudentId !== null &&
            rawStudentId !== "" &&
            !otherFields.studentId
          ) {
            return res.status(400).send({
              message: "সঠিক শিক্ষার্থী আইডি দিন",
            });
          }
        }

        // Update Database
        await resultsCollection.updateOne(
          query,
          {
            $set: {
              ...otherFields,
              subjects: updatedSubjects,
              total: total,
              ...auditFields(req),
            },
          }
        );

        // Get Updated Student
        const updatedStudent = await resultsCollection.findOne(
          query
        );

        // Recalculate Position for Entire Group
        const totalStudents = await updatePositions(
          resultsCollection,
          updatedStudent
        );

        // Get Final Updated Result
        const finalResult = await resultsCollection.findOne(
          query
        );

        await logAudit(auditLogsCollection, req, { type: "result", action: "update", studentId: finalResult.studentId || null, name: finalResult.name || null, detail: `${finalResult.examName || ""} ${finalResult.academicYear || ""}`.trim() });
        await notify(req, { type: "result", title: "ফলাফল হালনাগাদ হয়েছে", body: [finalResult.name, finalResult.examName].filter(Boolean).join(" — "), href: "/results/check", roles: ["admin", "teacher"], studentIds: [finalResult.studentId] });
        res.send({
          message: "Result updated successfully",
          total: finalResult.total,
          position: finalResult.position,
          totalStudents,
          result: finalResult,
        });

      } catch (error) {
        console.error("Update Error:", error);

        res.status(500).send({
          message: error.message,
        });
      }
    });

    // DELETE: Remove Result
    app.delete("/results/:id", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({
            message: "Invalid Result ID",
          });
        }

        const query = {
          _id: new ObjectId(id),
        };

        // Find Before Delete
        const student = await resultsCollection.findOne(query);

        if (!student) {
          return res.status(404).send({
            message: "Result not found",
          });
        }

        // Delete Result
        const result = await resultsCollection.deleteOne(
          query
        );

        // Update Remaining Students' Positions
        await updatePositions(
          resultsCollection,
          student
        );

        await logAudit(auditLogsCollection, req, { type: "result", action: "delete", studentId: student.studentId || null, name: student.name || null, detail: `${student.examName || ""} ${student.academicYear || ""}`.trim() });
        await notify(req, { type: "result", title: "ফলাফল মুছে ফেলা হয়েছে", body: [student.name, student.examName].filter(Boolean).join(" — "), href: "/results", roles: ["admin", "teacher"] });
        res.send({
          message: "Result deleted successfully",
          result,
        });

      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });


    // GET: অডিট ইতিহাস (শুধু admin key; frontend Admin সেশন যাচাই করে)
    app.get("/audit-log", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const query = {};
        if (req.query.type) query.type = String(req.query.type);
        if (req.query.studentId) query.studentId = normalizeStudentId(req.query.studentId) || String(req.query.studentId);
        const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
        const logs = await auditLogsCollection.find(query).sort({ at: -1 }).limit(limit).toArray();
        res.send({ success: true, logs });
      } catch (error) { res.status(500).send({ message: error.message }); }
    });

    // ---------- Admission Applications (অনলাইন ভর্তি ফরম) ----------
    // POST public (অভিভাবক জমা দেন); GET/PATCH/DELETE শুধু admin.
    // NID, জন্ম নিবন্ধন, মোবাইল — কোনো public GET নেই, তাই বাইরে যাবে না।
    const admissionRateLimit = new Map(); // ip -> [timestamps]
    const ADMISSION_FIELDS = [
      "applicationDate","classApplying","gender","studentNameBn","studentNameEn",
      "siblingsCount","dateOfBirth","birthRegistrationNo","fatherName","fatherNid",
      "motherName","motherNid","guardianName","guardianRelation",
      "permanentVillage","permanentPostOffice","permanentUpazila","permanentDistrict",
      "currentVillage","currentPostOffice","currentUpazila","currentDistrict",
      "bloodGroup","previousSchool","motherMobile","fatherMobile",
    ];
    const cleanAdmissionField = (value, max = 200) =>
      value === undefined || value === null
        ? ""
        : String(value).trim().slice(0, max);
    // মোবাইল নম্বরে কোন কোন অ্যাকাউন্ট আছে (ভর্তি ফরমের চেকবক্স)
    const MOBILE_ACCOUNT_VALUES = ["nagad", "bkash", "rocket", "bank"];
    const cleanMobileAccounts = (value) =>
      Array.isArray(value)
        ? MOBILE_ACCOUNT_VALUES.filter((v) => value.includes(v))
        : [];

    app.post("/admission-applications", async (req, res) => {
      try {
        const ip = req.ip || req.socket?.remoteAddress || "unknown";
        const now = Date.now();
        const recent = (admissionRateLimit.get(ip) || []).filter(
          (t) => now - t < 60 * 60 * 1000
        );
        if (recent.length >= 30) {
          return res.status(429).send({
            message: "অনেক বেশি আবেদন পাঠানো হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।",
          });
        }
        const body = req.body || {};
        const doc = {};
        for (const field of ADMISSION_FIELDS) {
          doc[field] = cleanAdmissionField(body[field], field === "previousSchool" ? 300 : 200);
        }
        // মোবাইল/আইডি সংখ্যা ইংরেজি ডিজিটে সংরক্ষণ
        for (const f of ["birthRegistrationNo","fatherNid","motherNid","siblingsCount"]) {
          doc[f] = toEnglishDigits(doc[f]).replace(/[\s-]/g, "");
        }
        doc.motherMobile = normalizeMobileNumber(doc.motherMobile);
        doc.fatherMobile = normalizeMobileNumber(doc.fatherMobile);
        // টিক দেওয়া অ্যাকাউন্ট: allowlist-এর বাইরের মান বাদ; নম্বর না থাকলে টিকও থাকবে না
        doc.motherMobileAccounts = doc.motherMobile
          ? cleanMobileAccounts(body.motherMobileAccounts)
          : [];
        doc.fatherMobileAccounts = doc.fatherMobile
          ? cleanMobileAccounts(body.fatherMobileAccounts)
          : [];
        const required = [
          ["studentNameBn", "শিক্ষার্থীর নাম (বাংলায়)"],
          ["classApplying", "ভর্তির শ্রেণি"],
          ["fatherName", "পিতার নাম"],
          ["motherName", "মাতার নাম"],
        ];
        for (const [field, label] of required) {
          if (!doc[field]) {
            return res.status(400).send({ message: `${label} দেওয়া আবশ্যক` });
          }
        }
        if (!doc.motherMobile && !doc.fatherMobile) {
          return res.status(400).send({
            message: "মায়ের অথবা বাবার মোবাইল নম্বর দেওয়া আবশ্যক",
          });
        }
        const admissionMobileErr =
          mobileFieldError(doc.motherMobile) ||
          mobileFieldError(doc.fatherMobile);
        if (admissionMobileErr) {
          return res.status(400).send({ message: admissionMobileErr });
        }
        // জন্মনিবন্ধন/আইডি: শুধু সংখ্যা, ১০ অথবা ১৭ ডিজিট
        for (const [field, label] of [
          ["birthRegistrationNo", "জন্ম নিবন্ধন নম্বর"],
          ["fatherNid", "পিতার আইডি নম্বর"],
          ["motherNid", "মাতার আইডি নম্বর"],
        ]) {
          doc[field] = doc[field].replace(/\D/g, "");
          if (doc[field] && ![10, 17].includes(doc[field].length)) {
            return res.status(400).send({
              message: `${label} ১০ অথবা ১৭ ডিজিটের হতে হবে`,
            });
          }
        }
        doc.siblingsCount = doc.siblingsCount.replace(/\D/g, "").slice(0, 2);
        const validClasses = ["প্রাক-প্রাথমিক ৪+","প্রাক-প্রাথমিক ৫+","প্রথম","দ্বিতীয়","তৃতীয়","চতুর্থ","পঞ্চম","প্রথম শ্রেণি","দ্বিতীয় শ্রেণি","তৃতীয় শ্রেণি","চতুর্থ শ্রেণি","পঞ্চম শ্রেণি"];
        if (!validClasses.includes(doc.classApplying)) {
          return res.status(400).send({ message: "সঠিক শ্রেণি বাছাই করুন" });
        }
        doc.status = "pending";
        doc.createdAt = new Date();
        doc.referenceNo =
          "ADM-" + new Date().getFullYear() + "-" +
          Math.random().toString(36).slice(2, 8).toUpperCase();
        const result = await admissionApplicationsCollection.insertOne(doc);
        recent.push(now);
        admissionRateLimit.set(ip, recent);
        notifyByEmail(
          `নতুন ভর্তি আবেদন — ${doc.studentNameBn} (${doc.classApplying})`,
          [
            "গয়হাট্টা মডেল সরকারি প্রাথমিক বিদ্যালয়ের ওয়েবসাইটে নতুন ভর্তি আবেদন জমা হয়েছে।",
            "",
            `শিক্ষার্থীর নাম: ${doc.studentNameBn}`,
            `ভর্তির শ্রেণি: ${doc.classApplying}`,
            `মোবাইল: ${doc.motherMobile || doc.fatherMobile}`,
            `রেফারেন্স নম্বর: ${doc.referenceNo}`,
            "",
            "আবেদনের তালিকা দেখুন: https://goyhatta-mgps.vercel.app/admissions/applications",
          ]
        );
        await notify(null, { type: "admission", title: "নতুন অনলাইন ভর্তি আবেদন এসেছে", body: [doc.studentNameBn, doc.classApplying].filter(Boolean).join(" — "), href: "/admissions/applications", roles: ["admin"] });
        res.status(201).send({
          message: "আপনার ভর্তি আবেদন সফলভাবে জমা হয়েছে",
          referenceNo: doc.referenceNo,
          insertedId: result.insertedId,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.get("/admission-applications", async (req, res) => {
      try {
        if (!isAdminRequest(req)) {
          return res.status(401).send({
            message: "অনুমতি নেই: সঠিক admin key দরকার",
          });
        }
        const filter = {};
        if (req.query.status) filter.status = String(req.query.status);
        const applications = await admissionApplicationsCollection
          .find(filter)
          .sort({ createdAt: -1 })
          .limit(1000)
          .toArray();
        res.send(applications);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.patch("/admission-applications/:id", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const status = String(req.body?.status || "");
        if (!["pending", "approved", "rejected"].includes(status)) {
          return res.status(400).send({ message: "সঠিক অবস্থা দিন" });
        }
        const application =
          await admissionApplicationsCollection.findOne({
            _id: new ObjectId(req.params.id),
          });
        if (!application) {
          return res.status(404).send({ message: "আবেদনটি পাওয়া যায়নি" });
        }

        // অনুমোদন করলে শিক্ষার্থীর তথ্যে অটো আইডিসহ এন্ট্রি তৈরি হয়
        // (আগে তৈরি থাকলে একই আইডি ফেরত যায়, দ্বিতীয়বার তৈরি হয় না)
        let studentId = application.studentId || null;
        if (status === "approved" && !studentId) {
          const year = new Date().getFullYear();
          const className = normalizeClassName(
            String(application.classApplying || "").replace(
              /\s*শ্রেণি$/,
              ""
            )
          );
          for (let attempt = 0; attempt < 20 && !studentId; attempt += 1) {
            const next = await computeNextStudentId(
              studentInfoCollection,
              studentsCollection,
              year
            );
            if (!next) {
              return res.status(400).send({
                message: "এই বছরের আইডির ক্রমিক শেষ হয়ে গেছে",
              });
            }
            const now = new Date();
            const doc = {
              studentId: next.studentId,
              name: normalizeName(application.studentNameBn),
              gender: application.gender || undefined,
              fatherName: application.fatherName || undefined,
              fatherMobile: application.fatherMobile || undefined,
              motherName: application.motherName || undefined,
              motherMobile: application.motherMobile || undefined,
              village: application.permanentVillage || undefined,
              dateOfBirth:
                normalizeDateOfBirth(application.dateOfBirth) ||
                undefined,
              currentClass: className || undefined,
              currentSection: String(application.classApplying || "").includes("প্রাক") ? SECTION_NA : "ক",
              status: "active",
              admissionYear: year,
              academicYear: year,
              createdAt: now,
              updatedAt: now,
              ...auditFields(req),
            };
            try {
              await studentInfoCollection.insertOne(doc);
              await saveYearHistoryEntries(studentYearHistoryCollection, [
                yearHistoryEntry(doc, { source: "admission-approval" }),
              ]);
              await logAudit(auditLogsCollection, req, { type: "student-info", action: "create", studentId: doc.studentId, name: doc.name, detail: "ভর্তি আবেদন অনুমোদন" });
              await notify(req, { type: "student-info", title: "নতুন শিক্ষার্থীর তথ্য যোগ হয়েছে", body: doc.name || "", href: "/student-info", roles: ["admin", "teacher"] });
              await syncRegistryFromInfo(studentsCollection, doc);
              studentId = next.studentId;
            } catch (error) {
              if (error.code !== 11000) throw error;
              // ক্রমিক অন্য কেউ নিয়ে নিয়েছে — পরেরটি নিয়ে আবার চেষ্টা
            }
          }
          if (!studentId) {
            return res.status(500).send({
              message: "অটো আইডি তৈরি করা যায়নি, আবার চেষ্টা করুন",
            });
          }
        }

        await admissionApplicationsCollection.updateOne(
          { _id: application._id },
          {
            $set: {
              status,
              updatedAt: new Date(),
              ...(studentId ? { studentId } : {}),
            },
          }
        );
        res.send({
          message:
            status === "approved" && studentId
              ? "আবেদন অনুমোদিত হয়েছে ও শিক্ষার্থীর আইডি তৈরি হয়েছে"
              : "আবেদনের অবস্থা হালনাগাদ হয়েছে",
          status,
          studentId,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.delete("/admission-applications/:id", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const result = await admissionApplicationsCollection.deleteOne({
          _id: new ObjectId(req.params.id),
        });
        if (!result.deletedCount) {
          return res.status(404).send({ message: "আবেদনটি পাওয়া যায়নি" });
        }
        res.send({ message: "আবেদনটি মুছে ফেলা হয়েছে" });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });


    // ---------- Feedback / পরামর্শ বার্তা ----------
    // POST public (যে কেউ মতামত পাঠাতে পারেন); GET/DELETE শুধু admin.
    // মোবাইল নম্বর private — কোনো public GET নেই।
    const feedbackRateLimit = new Map();
    app.post("/feedback", async (req, res) => {
      try {
        const ip = req.ip || req.socket?.remoteAddress || "unknown";
        const now = Date.now();
        const recent = (feedbackRateLimit.get(ip) || []).filter(
          (t) => now - t < 60 * 60 * 1000
        );
        if (recent.length >= 30) {
          return res.status(429).send({
            message: "অনেক বেশি বার্তা পাঠানো হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।",
          });
        }
        const body = req.body || {};
        const clean = (v, max) =>
          v === undefined || v === null ? "" : String(v).trim().slice(0, max);
        const doc = {
          name: clean(body.name, 120),
          mobile: normalizeMobileNumber(clean(body.mobile, 30)),
          subject: clean(body.subject, 200),
          message: clean(body.message, 3000),
          createdAt: new Date(),
        };
        if (!doc.name) {
          return res.status(400).send({ message: "আপনার নাম দেওয়া আবশ্যক" });
        }
        if (!doc.message) {
          return res.status(400).send({ message: "বার্তা লেখা আবশ্যক" });
        }
        const fbMobileErr = mobileFieldError(doc.mobile);
        if (fbMobileErr) {
          return res.status(400).send({ message: fbMobileErr });
        }
        const result = await feedbackCollection.insertOne(doc);
        recent.push(now);
        feedbackRateLimit.set(ip, recent);
        notifyByEmail(
          `নতুন বার্তা — ${doc.name}${doc.subject ? ` (${doc.subject})` : ""}`,
          [
            "গয়হাট্টা মডেল সরকারি প্রাথমিক বিদ্যালয়ের ওয়েবসাইটে নতুন মতামত/বার্তা এসেছে।",
            "",
            `নাম: ${doc.name}`,
            ...(doc.mobile ? [`মোবাইল: ${doc.mobile}`] : []),
            ...(doc.subject ? [`বিষয়: ${doc.subject}`] : []),
            `বার্তা: ${doc.message}`,
            "",
            "প্রাপ্ত বার্তা দেখুন: https://goyhatta-mgps.vercel.app/advice/messages",
          ]
        );
        await notify(null, { type: "feedback", title: "পরামর্শ বাক্সে নতুন বার্তা এসেছে", body: [doc.name, doc.subject].filter(Boolean).join(" — "), href: "/advice/messages", roles: ["admin"] });
        res.status(201).send({
          message: "আপনার বার্তা সফলভাবে পাঠানো হয়েছে। ধন্যবাদ!",
          insertedId: result.insertedId,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.get("/feedback", async (req, res) => {
      try {
        if (!isAdminRequest(req)) {
          return res.status(401).send({
            message: "অনুমতি নেই: সঠিক admin key দরকার",
          });
        }
        const messages = await feedbackCollection
          .find({})
          .sort({ createdAt: -1 })
          .limit(1000)
          .toArray();
        res.send(messages);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.delete("/feedback/:id", async (req, res) => {
      try {
        if (!isAdminRequest(req)) {
          return res.status(401).send({
            message: "অনুমতি নেই: সঠিক admin key দরকার",
          });
        }
        const result = await feedbackCollection.deleteOne({
          _id: new ObjectId(req.params.id),
        });
        if (!result.deletedCount) {
          return res.status(404).send({ message: "বার্তাটি পাওয়া যায়নি" });
        }
        res.send({ message: "বার্তাটি মুছে ফেলা হয়েছে" });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ---------- School settings ----------
    // GET সবার জন্য (বিদ্যালয়ের প্রকাশ্য তথ্য); PUT শুধু admin key দিয়ে
    app.get("/school-settings", async (req, res) => {
      try {
        const doc = await schoolSettingsCollection.findOne({
          _id: "school-settings",
        });
        res.send({ success: true, data: publicSchoolSettings(doc) });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.put("/school-settings", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const body = req.body || {};
        const doc = {};
        const limits = {
          name: 200,
          address: 300,
          established: 20,
          emisCode: 30,
          schoolCode: 30,
          email: 120,
        };
        for (const field of SCHOOL_SETTINGS_FIELDS) {
          const value =
            body[field] === undefined || body[field] === null
              ? ""
              : String(body[field]).trim().slice(0, limits[field]);
          if (!value) {
            return res.status(400).send({
              message: "বিদ্যালয়ের সব তথ্য (নাম, ঠিকানা, স্থাপিত, EMIS, School Code, Email) দেওয়া আবশ্যক",
            });
          }
          doc[field] = value;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(doc.email)) {
          return res.status(400).send({
            message: "সঠিক Email ঠিকানা দিন",
          });
        }
        if (body.logo === undefined || body.logo === null || body.logo === "") {
          doc.logo = null;
        } else if (photoFieldError(body.logo)) {
          return res.status(400).send({
            message: "লোগো ছবি সঠিক নয় বা আকারে বেশি বড়",
          });
        } else {
          doc.logo = body.logo;
        }
        doc.updatedAt = new Date();
        await schoolSettingsCollection.updateOne(
          { _id: "school-settings" },
          { $set: doc },
          { upsert: true }
        );
        res.send({
          success: true,
          message: "বিদ্যালয়ের তথ্য সংরক্ষণ হয়েছে",
          data: publicSchoolSettings(doc),
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ---------- Student PIN Routes ----------
    // পিনের hash কখনো response-এ যায় না; plain পিন শুধু bulk
    // তৈরির response-এ একবারই ফেরত যায় (ছাপিয়ে দেওয়ার জন্য)

    // POST: একসাথে অনেক শিক্ষার্থীর জন্য আলাদা random পিন (admin)
    // mode "missing": যাদের পিন এখনো নেই শুধু তাদের
    // mode "reset": মিলে যাওয়া সবার জন্য নতুন পিন
    app.post("/student-pin/bulk", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const mode = req.body?.mode;
        if (mode !== "missing" && mode !== "reset") {
          return res.status(400).send({
            message:
              'mode "missing" অথবা "reset" হতে হবে',
          });
        }
        const query = { status: "active" };
        if (req.body?.currentClass) {
          query.currentClass = normalizeClassName(
            req.body.currentClass
          );
        }
        if (req.body?.currentSection) {
          query.currentSection = normalizeSection(
            req.body.currentSection
          );
        }
        let students = await studentInfoCollection
          .find(query)
          .sort({
            currentClass: 1,
            currentSection: 1,
            currentRoll: 1,
            studentId: 1,
          })
          .toArray();
        if (mode === "missing") {
          const existingPins = await studentPinsCollection
            .find(
              {
                studentId: {
                  $in: students.map((s) => s.studentId),
                },
              },
              { projection: { studentId: 1 } }
            )
            .toArray();
          const withPin = new Set(
            existingPins.map((doc) => doc.studentId)
          );
          students = students.filter(
            (student) => !withPin.has(student.studentId)
          );
        }
        if (students.length > 600) {
          return res.status(400).send({
            message:
              "একবারে সর্বোচ্চ ৬০০ শিক্ষার্থীর পিন তৈরি করা যাবে; শ্রেণি/শাখা দিয়ে ভাগ করে করুন",
          });
        }
        const now = new Date();
        const generated = students.map((student) => ({
          studentId: student.studentId,
          name: student.name,
          currentClass: student.currentClass,
          currentSection: student.currentSection,
          currentRoll: student.currentRoll,
          pin: String(crypto.randomInt(100000, 1000000)),
        }));
        if (generated.length > 0) {
          await studentPinsCollection.bulkWrite(
            generated.map((item) => ({
              updateOne: {
                filter: { studentId: item.studentId },
                update: {
                  $set: {
                    studentId: item.studentId,
                    pinHash: hashPin(item.pin),
                    mustChange: true,
                    attempts: 0,
                    lockUntil: null,
                    updatedAt: now,
                    updatedBy: "admin-bulk",
                  },
                },
                upsert: true,
              },
            }))
          );
        }
        res.send({
          success: true,
          count: generated.length,
          generated,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // POST: শিক্ষার্থীর পিন দিয়ে লগইন (public)
    app.post("/student-pin/login", async (req, res) => {
      try {
        const studentId = normalizeStudentId(
          req.body?.studentId
        );
        const pin = normalizePin(req.body?.pin);
        if (!studentId) {
          return res.status(400).send({
            message: "সঠিক শিক্ষার্থী আইডি দিন",
          });
        }
        if (!pin) {
          return res
            .status(400)
            .send({ message: PIN_FORMAT_MESSAGE });
        }
        const doc = await studentPinsCollection.findOne({
          studentId,
        });
        // পিন সেট না থাকলে কোনো doc তৈরি হয় না; বার্তা generic
        if (!doc) {
          return res.status(401).send({
            message: "আইডি বা পিন সঠিক নয়",
          });
        }
        if (isPinLocked(doc)) {
          return res.status(429).send({
            message:
              "অনেকবার ভুল পিন দেওয়া হয়েছে। ১৫ মিনিট পর আবার চেষ্টা করুন",
          });
        }
        if (!verifyPinHash(pin, doc.pinHash)) {
          await registerFailedPinAttempt(
            studentPinsCollection,
            doc
          );
          return res.status(401).send({
            message: "আইডি বা পিন সঠিক নয়",
          });
        }
        await studentPinsCollection.updateOne(
          { studentId },
          {
            $set: {
              attempts: 0,
              lockUntil: null,
              updatedAt: new Date(),
            },
          }
        );
        res.send({
          success: true,
          studentId,
          mustChange: !!doc.mustChange,
          token: signStudentToken(studentId, doc.mustChange),
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // POST: শিক্ষার্থীর নিজের পিন বদলানো
    // Frontend student cookie যাচাই করে admin key দিয়ে ডাকে
    app.post("/student-pin/change", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const studentId = normalizeStudentId(
          req.body?.studentId
        );
        const currentPin = normalizePin(req.body?.currentPin);
        const newPin = normalizePin(req.body?.newPin);
        if (!studentId) {
          return res.status(400).send({
            message: "সঠিক শিক্ষার্থী আইডি দিন",
          });
        }
        if (!currentPin || !newPin) {
          return res
            .status(400)
            .send({ message: PIN_FORMAT_MESSAGE });
        }
        if (newPin === currentPin) {
          return res.status(400).send({
            message:
              "নতুন পিন আগের পিনের মতো হতে পারবে না",
          });
        }
        const doc = await studentPinsCollection.findOne({
          studentId,
        });
        if (!doc) {
          return res.status(401).send({
            message: "আইডি বা পিন সঠিক নয়",
          });
        }
        if (isPinLocked(doc)) {
          return res.status(429).send({
            message:
              "অনেকবার ভুল পিন দেওয়া হয়েছে। ১৫ মিনিট পর আবার চেষ্টা করুন",
          });
        }
        if (!verifyPinHash(currentPin, doc.pinHash)) {
          await registerFailedPinAttempt(
            studentPinsCollection,
            doc
          );
          return res.status(401).send({
            message: "আইডি বা পিন সঠিক নয়",
          });
        }
        await studentPinsCollection.updateOne(
          { studentId },
          {
            $set: {
              pinHash: hashPin(newPin),
              mustChange: false,
              attempts: 0,
              lockUntil: null,
              updatedAt: new Date(),
              updatedBy: "student",
            },
          }
        );
        res.send({
          success: true,
          message: "পিন সফলভাবে বদলানো হয়েছে",
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // PUT: একজন শিক্ষার্থীর পিন সেট/রিসেট (admin)
    app.put("/student-pin/:studentId", async (req, res) => {
      try {
        if (!requireWriteAccess(req, res)) return;
        const studentId = normalizeStudentId(
          req.params.studentId
        );
        if (!studentId) {
          return res.status(400).send({
            message: "সঠিক শিক্ষার্থী আইডি দিন",
          });
        }
        const pin = normalizePin(req.body?.pin);
        if (!pin) {
          return res
            .status(400)
            .send({ message: PIN_FORMAT_MESSAGE });
        }
        const student = await studentInfoCollection.findOne({
          studentId,
        });
        if (!student) {
          return res.status(404).send({
            message: "এই আইডির কোনো শিক্ষার্থী পাওয়া যায়নি",
          });
        }
        await studentPinsCollection.updateOne(
          { studentId },
          {
            $set: {
              studentId,
              pinHash: hashPin(pin),
              mustChange: true,
              attempts: 0,
              lockUntil: null,
              updatedAt: new Date(),
              updatedBy: "admin",
            },
          },
          { upsert: true }
        );
        res.send({
          success: true,
          message: "শিক্ষার্থীর পিন সেট করা হয়েছে",
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // DELETE: শিক্ষার্থীর পিন মুছে ফেলা (admin)
    app.delete(
      "/student-pin/:studentId",
      async (req, res) => {
        try {
          if (!requireWriteAccess(req, res)) return;
          const studentId = normalizeStudentId(
            req.params.studentId
          );
          if (!studentId) {
            return res.status(400).send({
              message: "সঠিক শিক্ষার্থী আইডি দিন",
            });
          }
          const result =
            await studentPinsCollection.deleteOne({
              studentId,
            });
          res.send({
            success: true,
            deletedCount: result.deletedCount,
            message:
              result.deletedCount > 0
                ? "শিক্ষার্থীর পিন মুছে ফেলা হয়েছে"
                : "এই শিক্ষার্থীর কোনো পিন ছিল না",
          });
        } catch (error) {
          res.status(500).send({ message: error.message });
        }
      }
    );

    // GET: পিন আছে কিনা ও অবস্থা (admin; hash ফেরত যায় না)
    app.get(
      "/student-pin/:studentId/status",
      async (req, res) => {
        try {
          if (!requireWriteAccess(req, res)) return;
          const studentId = normalizeStudentId(
            req.params.studentId
          );
          if (!studentId) {
            return res.status(400).send({
              message: "সঠিক শিক্ষার্থী আইডি দিন",
            });
          }
          const doc = await studentPinsCollection.findOne({
            studentId,
          });
          res.send({
            success: true,
            studentId,
            hasPin: !!doc,
            mustChange: !!doc?.mustChange,
            locked: isPinLocked(doc),
          });
        } catch (error) {
          res.status(500).send({ message: error.message });
        }
      }
    );

    // Test Route
    app.get("/", (req, res) => {
      res.send("School Website Server is Running!");
    });

    // Start Server
    app.listen(port, () => {
      console.log(
        `Example app listening on port ${port}`
      );
    });

    // MongoDB Ping
    await client.db("admin").command({
      ping: 1,
    });

    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );

  } catch (error) {
    console.error("Server Error:", error);
  }
}

run();
