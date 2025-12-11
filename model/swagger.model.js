const mongoose = require("mongoose");

const swaggerSchema = new mongoose.Schema({
    filename: { type: String, required: true, unique: true },
    content: { type: Object, required: true },
    createdAt: { type: Date, default: Date.now }
  });

  const SwaggerModel = mongoose.model("Swagger", swaggerSchema);

  module.exports = SwaggerModel;