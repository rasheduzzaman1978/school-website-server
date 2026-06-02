const dns = require("dns");
dns.setServers(["8.8.8.8", "8.8.4.4"]);

require('dotenv').config();

const express = require('express');
const app = express();
const cors = require('cors');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
const port = process.env.PORT || 8000;

app.use(cors());
app.use(express.json());

const uri = process.env.MONGODB_URI

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  }
});

async function run() {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    await client.connect();

    const db = client.db("school-website");
    const resultsCollection = db.collection("results");

    app.get('/results', async (req, res) => {
        const result = await resultsCollection.find().toArray();
        res.send(result); 
    });

    app.get('/results/:id', async (req, res) => {
        const id = req.params.id;
        const query = {
            _id : new ObjectId(id)
        }

        const result =await resultsCollection.findOne(query);
        console.log('results', id)
        
        res.send(result);
    });

    app.post('/results', async (req, res) => {
      try {
        const newResult = req.body;

        console.log("new result", newResult);

        const result = await resultsCollection.insertOne(newResult);

        res.send(result);

      } catch (error) {
        res.status(500).send({
          message: error.message
        });
      }
    });

    app.patch('/results/:id', async (req, res) => {
        const id = req.params.id;
        const query = {
            _id : new ObjectId(id)
        }
        const update = {
            $set: req.body
        }

        const result = await resultsCollection.updateOne(query, update);
        res.send(result);
    });

    app.delete('/results/:id', async (req, res) => {
        const id = req.params.id;
        const query = {
            _id : new ObjectId(id)
        }

        const result =await resultsCollection.deleteOne(query);
                
        res.send(result);
    });

    // Send a ping to confirm a successful connection
    await client.db("admin").command({ ping: 1 });
    console.log("Pinged your deployment. You successfully connected to MongoDB!");
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir);

app.get('/', (req, res) => {
  res.send('Hello World!')
})

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`)
})