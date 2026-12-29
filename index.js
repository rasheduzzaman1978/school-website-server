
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
app.use(express.json());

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

// Calculate Total
const calculateTotal = (subjects = {}) => {
  return subjectKeys.reduce((sum, subject) => {
    return sum + (Number(subjects[subject]) || 0);
  }, 0);
};

// Automatic Position Update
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

async function run() {
  try {
    await client.connect();

    const db = client.db("school-website");
    const resultsCollection = db.collection("results");

    console.log("MongoDB Connected Successfully!");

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
        const newResult = {
          ...req.body,
          subjects: req.body.subjects || {},
        };

        // Automatically Calculate Total
        newResult.total = calculateTotal(
          newResult.subjects
        );

        // Initial Position
        newResult.position = 0;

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
        const updatedSubjects = {
          ...existingResult.subjects,
          ...(req.body.subjects || {}),
        };

        // Calculate Total Automatically
        const total = calculateTotal(updatedSubjects);

        // Do not accept manually submitted total/position
        const {
          subjects,
          total: ignoredTotal,
          position: ignoredPosition,
          _id,
          ...otherFields
        } = req.body;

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
