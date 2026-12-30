
const dns = require("dns");
dns.setServers(["8.8.8.8", "8.8.4.4"]);

require("dotenv").config();

const express = require("express");
const cors = require("cors");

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
    class: student.class,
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

// Student ID-র canonical রূপ: YYYY-NNNN
// 2027-1, 2027-001, ২০২৭-০০১, 20270001 — সবই হবে 2027-0001
// YYYY+serial pattern-এ না মিললে (যেমন পুরনো demo ID 2025-3-K-001)
// ID যেমন আছে তেমনই থাকে (শুধু বাংলা সংখ্যা ইংরেজি হয়ে যায়)
const normalizeStudentId = (studentId) => {
  if (studentId === undefined || studentId === null) {
    return studentId;
  }

  const converted = toEnglishDigits(String(studentId).trim());

  // হাইফেন/ফাঁকা জায়গা বাদ দিয়ে YYYY + serial কিনা যাচাই
  const compact = converted.replace(/[\s\-–—]/g, "");
  const match = /^(\d{4})(\d+)$/.exec(compact);

  if (!match) {
    return converted;
  }

  const year = match[1];
  const serial = Number(match[2]);

  return `${year}-${String(serial).padStart(4, "0")}`;
};

// "2027-0001" ধরনের ID থেকে ভর্তির বছর বের করা
const parseAdmissionYear = (studentId) => {
  const match = /^(\d{4})-\d{4}$/.exec(
    String(studentId || "").trim()
  );
  return match ? Number(match[1]) : undefined;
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

const BULK_LIMIT = 3000;

async function run() {
  try {
    await client.connect();

    const db = client.db("school-website");
    const resultsCollection = db.collection("results");
    const studentsCollection = db.collection("students");

    // একই studentId দুইবার যাতে না থাকে
    await studentsCollection.createIndex(
      { studentId: 1 },
      { unique: true }
    );

    // Duplicate result খোঁজা দ্রুত করার জন্য (unique নয়)
    await resultsCollection.createIndex({
      studentId: 1,
      academicYear: 1,
      examName: 1,
    });

    console.log("MongoDB Connected Successfully!");

    // ---------- Students (Registry) ----------

    // POST: Bulk Add Students
    app.post("/students/bulk", async (req, res) => {
      try {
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
          toInsert.push(doc);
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

    // ---------- Results ----------

    // POST: Bulk Add Results
    app.post("/results/bulk", async (req, res) => {
      try {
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

        for (const doc of docs) {
          const skipInfo = {
            studentId: doc.studentId || null,
            name: doc.name || null,
            academicYear: doc.academicYear ?? null,
            examName: doc.examName || null,
          };

          // Registry-তে একই ID অন্য নামে থাকলে বাদ
          if (doc.studentId && doc.name) {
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
            doc.class ?? null,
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
            doc.class ?? null,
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
    app.get("/results", async (req, res) => {
      try {
        const results = await resultsCollection
          .find()
          .toArray();

        res.send(results);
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

        res.send(result);
      } catch (error) {
        res.status(500).send({
          message: error.message,
        });
      }
    });

    // POST: Add New Result
    app.post("/results", async (req, res) => {
      try {
        const newResult = buildResultDoc(req.body || {});

        // Registry যাচাই: একই ID অন্য নামে থাকলে আটকানো,
        // না থাকলে auto-create
        if (newResult.studentId && newResult.name) {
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
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({
            message: "Invalid Result ID",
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
          otherFields.studentId = normalizeStudentId(
            otherFields.studentId
          );
        }

        // Update Database
        await resultsCollection.updateOne(
          query,
          {
            $set: {
              ...otherFields,
              subjects: updatedSubjects,
              total: total,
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
