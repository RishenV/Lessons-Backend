const express = require('express');
const app = express();
const PORT = process.env.PORT || 3200;
const path = require('path');
const morgan = require('morgan');

app.use(morgan(':method :url :status :res[content-length] - :response-time ms'));

//Load and serve static images
app.use('/images', express.static(path.join(__dirname, 'images')));

app.use('/images', function(req, res) {
    res.status(404).json({
        message: "Image not found"
    });
});

const cors = require('cors');
app.use(cors());
app.use(express.json());

require("dotenv").config({ path: "./config.env" });

const { MongoClient } = require("mongodb");

const uri = process.env.MONGODB_PREFIX +
    process.env.MONGODB_USERNAME + ":" +
    process.env.MONGODB_PASSWORD +
    process.env.MONGODB_URL;

const client = new MongoClient(uri);

let db1;

async function connectToMongoDB() {
    try {
        await client.connect();
        console.log("You successfully connected to MongoDB!");
        db1 = client.db("Lessons");
    } catch (err) {
        console.dir(err);
    }
}

connectToMongoDB();

// GET: Search lessons across subject, location, price, and available spaces
app.get("/lessons/search", async function(request, response) {
    const searchTerm = request.query.q;

    if (typeof searchTerm !== "string" || !searchTerm.trim()) {
        return response.status(400).json({
            error: "A search term is required."
        });
    }

    const searchPattern = searchTerm.trim().replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
    );
    const searchableFields = [
        "subject",
        "location",
        "price",
        "spaces",
        "teacher",
        "firstName",
        "lastName",
        "teacher.firstName",
        "teacher.lastName"
    ];
    const matchingFields = searchableFields.map(field => ({
        $regexMatch: {
            input: {
                $convert: {
                    input: `$${field}`,
                    to: "string",
                    onError: "",
                    onNull: ""
                }
            },
            regex: searchPattern,
            options: "i"
        }
    }));

    try {
        const collection = db1.collection("Lesson");
        const results = await collection.aggregate([
            {
                $match: {
                    $expr: {
                        $or: matchingFields
                    }
                }
            }
        ]).toArray();

        response.json(results);
    } catch (error) {
        console.error(error);
        response.status(500).json({
            error: "Unable to search lessons."
        });
    }
});

// GET: Retrieve all lessons
app.get("/lessons", async function(request, response) {
    let collection = db1.collection("Lesson");
    let results = await collection.find({}).toArray();

    response.send(results);
});

// GET: Retrieve the number of slots purchased for a lesson
app.get("/enrolment/:lessonid", async function(request, response) {
    const lessonId = Number(request.params.lessonid);

    if (!Number.isInteger(lessonId)) {
        return response.status(400).json({
            error: "Lesson ID must be an integer."
        });
    }

    try {
        const lesson = await db1.collection("Lesson").findOne(
            { id: lessonId },
            { projection: { spaces: 1, totalSpaces: 1 } }
        );

        if (
            lesson &&
            Number.isInteger(lesson.totalSpaces) &&
            Number.isInteger(lesson.spaces)
        ) {
            return response.json(
                Math.max(0, lesson.totalSpaces - lesson.spaces)
            );
        }

        const results = await db1.collection("Orders").aggregate([
            { $unwind: "$lessons" },
            { $match: { "lessons.id": lessonId } },
            {
                $group: {
                    _id: null,
                    enrolment: { $sum: "$lessons.quantity" }
                }
            }
        ]).toArray();

        response.json(results.length === 0 ? 0 : results[0].enrolment);
    } catch (error) {
        console.error(error);
        response.status(500).json({
            error: "Unable to retrieve lesson enrolment."
        });
    }
});

// POST: Place a new order
app.post("/orders", async function(request, response) {
    const body = request.body;
    const lessons = body && body.lessons;
    const isFrontendOrder =
        request.get("x-frontend-order") === "true";

    // Validate order
    if (
        !Array.isArray(lessons) ||
        lessons.length === 0 ||
        lessons.some(item =>
            !item ||
            !Number.isInteger(Number(item.id)) ||
            !Number.isInteger(item.quantity) ||
            item.quantity <= 0
        )
    ) {
        return response.status(400).json({
            error: "Order must contain valid lesson IDs and quantities."
        });
    }

    // Combine duplicate lesson IDs
    const quantities = {};

    for (const item of lessons) {
        const id = Number(item.id);
        quantities[id] = (quantities[id] || 0) + item.quantity;
    }

    const orderCollection = db1.collection("Orders");
    const lessonCollection = db1.collection("Lesson");
    const updatedLessons = [];

    try {
        // Postman/API POST requests update spaces directly.
        // Frontend POST requests leave spaces for the frontend PUT requests.
        if (!isFrontendOrder) {
            for (const id in quantities) {
                const quantity = quantities[id];

                const result = await lessonCollection.updateOne(
                    {
                        id: Number(id),
                        spaces: { $gte: quantity }
                    },
                    {
                        $inc: { spaces: -quantity }
                    }
                );

                if (result.modifiedCount === 0) {
                    throw new Error(
                        "Lesson " + id + " was not found or has insufficient spaces."
                    );
                }

                updatedLessons.push({
                    id: Number(id),
                    quantity: quantity
                });
            }
        }

        // Save order in MongoDB
        const result = await orderCollection.insertOne(body);

        response.status(201).json({
            message: isFrontendOrder
                ? "Order saved successfully."
                : "Order saved and lesson spaces updated successfully.",
            orderId: result.insertedId
        });

    } catch (error) {
        let rollbackFailed = false;

        for (const item of updatedLessons) {
            try {
                const rollback = await lessonCollection.updateOne(
                    { id: item.id },
                    { $inc: { spaces: item.quantity } }
                );

                if (rollback.matchedCount === 0) {
                    throw new Error("Lesson " + item.id + " was not found.");
                }
            } catch (rollbackError) {
                rollbackFailed = true;
                console.error("Unable to restore lesson spaces.", rollbackError);
            }
        }

        console.error(error);

        response.status(rollbackFailed ? 500 : 400).json({
            error: rollbackFailed
                ? "Order failed and lesson spaces could not be restored."
                : error.message || "Unable to place order."
        });
    }
});

// PUT: Update lesson attributes
app.put("/lessons/:id", async function(request, response) {
    const id = Number(request.params.id);
    const updates = request.body;

    if (
        !updates ||
        typeof updates !== "object" ||
        Array.isArray(updates) ||
        Object.keys(updates).length === 0
    ) {
        return response.status(400).json({
            error: "At least one lesson attribute is required."
        });
    }

    const attributeNames = Object.keys(updates);

    if (
        attributeNames.some(name =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
            name === "_id" ||
            name === "id" ||
            name === "totalSpaces" ||
            name === "__proto__" ||
            name === "prototype" ||
            name === "constructor"
        )
    ) {
        return response.status(400).json({
            error: "Lesson attributes must be valid mutable field names."
        });
    }

    if (
        Object.prototype.hasOwnProperty.call(updates, "spaces") &&
        (!Number.isInteger(updates.spaces) || updates.spaces < 0)
    ) {
        return response.status(400).json({
            error: "Spaces must be a valid non-negative integer."
        });
    }

    try {
        const collection = db1.collection("Lesson");

        const result = await collection.updateOne(
            { id: id },
            {
                $set: updates
            }
        );

        if (result.matchedCount === 0) {
            return response.status(404).json({
                error: "Lesson not found."
            });
        }

        response.json({
            message: "Lesson updated successfully."
        });

    } catch (error) {
        console.error(error);

        response.status(500).json({
            error: "Unable to update lesson."
        });
    }
});


app.listen(PORT, function() {
    console.log("App started on port " + PORT);
});