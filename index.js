const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { v4: uuidv4 } = require('uuid');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const SwaggerModel = require('./model/swagger.model');
const mongoose = require('mongoose');
const yaml = require('js-yaml');
require('dotenv').config();

const app = express();
const port = 3001;

const routes = new Map();

const VARIABLE_REGEX = /^\{\{.+\}\}$/;
const isVariableToken = (value) =>
  typeof value === 'string' && VARIABLE_REGEX.test(value.trim());

app.use(cors());

const upload = multer({ storage: multer.memoryStorage() });

mongoose
  .connect(process.env.MONGO_URI)
  .then(async () => {
    await seedSwaggersFromFiles();
    await refreshRoutes();
    app.listen(port, '0.0.0.0', () => {
      console.log(`server running on port ${port}`);
    });
  })
  .catch((err) => console.error('MongoDB connection error:', err));

app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
app.use(
  bodyParser.json({
    limit: '50mb',
    type: (req) =>
      req.headers['content-type'] &&
      req.headers['content-type'].includes('application/json'),
    verify: (req, res, buf) => {
      try {
        if (
          buf &&
          buf.length &&
          req.headers['content-type']?.includes('application/json')
        ) {
          JSON.parse(buf);
        }
      } catch (e) {
        res.status(400).json({
          error: 'Invalid JSON in request body',
          message: e.message,
        });
        throw e;
      }
    },
  })
);

app.post('/add', upload.single('file'), async (req, res) => {
  try {
    if (!req.file && !req.body) {
      return res.status(400).json({ error: 'No file or JSON body provided' });
    }

    let content;
    let filename;

    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      const fileString = req.file.buffer.toString();

      if (ext === '.json') {
        try {
          content = JSON.parse(fileString);
        } catch (e) {
          return res.status(400).json({ error: 'Invalid JSON file' });
        }
      } else if (ext === '.yaml' || ext === '.yml') {
        try {
          content = yaml.load(fileString);
        } catch (e) {
          return res.status(400).json({ error: 'Invalid YAML file' });
        }
      } else {
        return res
          .status(400)
          .json({ error: 'Only .json and .yaml files are allowed' });
      }

      filename = req.file.originalname;
    } else if (req.body) {
      content = req.body;
      filename = req.query.filename || `upload-${Date.now()}.json`;
    }

    if (
      !content ||
      typeof content !== 'object' ||
      (!content.swagger && !content.openapi)
    ) {
      return res
        .status(400)
        .json({ error: 'Invalid Swagger/OpenAPI file: missing version field' });
    }

    await SwaggerModel.findOneAndUpdate(
      { filename },
      { content, filename },
      { upsert: true, new: true }
    );

    await refreshRoutes();
    res.json({ message: 'Swagger added/updated successfully', filename });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/delete/:filename', async (req, res) => {
  try {
    const { filename } = req.params;
    const result = await SwaggerModel.findOneAndDelete({ filename });
    if (!result) {
      return res.status(404).json({ error: 'File not found' });
    }
    await refreshRoutes();
    res.json({ message: 'Swagger deleted successfully' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/files', async (req, res) => {
  try {
    const files = await SwaggerModel.find({}, 'filename createdAt');
    res.json(files);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.use((req, res, next) => {
  const method = req.method.toLowerCase();
  const path = req.path;

  // Check direct match
  const routeKey = `${method}:${path}`;
  const handler = routes.get(routeKey);

  if (handler) {
    return handler(req, res);
  }

  const matched = matchRoute(method, path);
  if (matched) {
    return matched.handler(req, res);
  }

  res.status(404).json({
    error: 'Route not found',
    path: req.path,
    method: req.method,
  });
});

async function refreshRoutes() {
  routes.clear();
  const swaggers = await SwaggerModel.find();

  swaggers.forEach((doc) => {
    try {
      const spec = doc.content;
      const specClone = JSON.parse(JSON.stringify(spec));

      specClone._exampleRegistry = new Map();
      specClone._namedExampleRegistry = new Map();
      specClone._filename = doc.filename;

      if (specClone.servers && specClone.servers.length > 0) {
        try {
          const serverUrl = specClone.servers[0].url;
          if (serverUrl.startsWith('http')) {
            const urlObj = new URL(serverUrl);
            specClone._basePath = urlObj.pathname.replace(/\/$/, '');
          } else {
            specClone._basePath = serverUrl.replace(/\/$/, '');
          }
        } catch (e) {
          console.warn(
            `Failed to parse server URL for ${doc.filename}: ${e.message}`
          );
          specClone._basePath = '';
        }
      } else {
        specClone._basePath = '';
      }

      buildExampleRegistry(specClone);
      registerMockRoutes(specClone);
    } catch (e) {
      console.error(`Error loading swagger ${doc.filename}:`, e);
    }
  });
}

async function seedSwaggersFromFiles() {
  try {
    const count = await SwaggerModel.countDocuments();
    if (count > 0) {
      return;
    }

    const swaggerDir = path.join(__dirname, 'swaggers');
    if (!fs.existsSync(swaggerDir)) return;

    const files = fs.readdirSync(swaggerDir).filter((f) => f.endsWith('.json'));

    for (const file of files) {
      try {
        const filePath = path.join(swaggerDir, file);
        const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        await SwaggerModel.create({ filename: file, content });
        console.log(`Seeded ${file} to MongoDB`);
      } catch (error) {
        console.error(`Failed to seed ${file}:`, error.message);
      }
    }
  } catch (e) {
    console.error('Seeding error:', e);
  }
}

function matchRoute(method, path) {
  for (const [routeKey, handler] of routes.entries()) {
    const [routeMethod, routePath] = routeKey.split(':');

    if (routeMethod !== method) continue;
    const pattern =
      '^' + routePath.replace(/\//g, '\\/').replace(/:[^/]+/g, '([^/]+)') + '$';
    const regex = new RegExp(pattern);

    if (regex.test(path)) {
      return { handler };
    }
  }
  return null;
}

function buildExampleRegistry(spec) {
  spec._exampleRegistry.clear();
  spec._namedExampleRegistry.clear();

  if (!spec.paths) return;

  Object.entries(spec.paths).forEach(([path, pathItem]) => {
    Object.entries(pathItem).forEach(([method, operation]) => {
      if (!['get', 'post', 'put', 'delete', 'patch'].includes(method)) return;

      const requestContent = operation.requestBody?.content;
      if (requestContent) {
        Object.entries(requestContent).forEach(([contentType, content]) => {
          if (content.examples) {
            Object.entries(content.examples).forEach(
              ([exampleName, exampleData]) => {
                if (exampleData && typeof exampleData === 'object') {
                  const exampleValue = exampleData.value || exampleData;
                  if (exampleValue && typeof exampleValue === 'object') {
                    const exampleKey = generateDynamicExampleKey(exampleValue);

                    const registryEntry = {
                      path,
                      method,
                      exampleName,
                      contentType,
                      responseCode: exampleData['x-responseCode'] || '200',
                      requestExample: exampleValue,
                    };

                    spec._exampleRegistry.set(exampleKey, registryEntry);

                    const namedKey = `${path}:${method}:${exampleName}`;
                    spec._namedExampleRegistry.set(namedKey, registryEntry);
                  }
                }
              }
            );
          }
        });
      }

      const responses = operation.responses || {};
      Object.entries(responses).forEach(([statusCode, response]) => {
        const responseContent = response.content?.['application/json'];
        if (responseContent?.examples) {
          Object.entries(responseContent.examples).forEach(
            ([exampleName, exampleData]) => {
              if (exampleData && exampleData.value) {
                const exampleKey = `response:${path}:${method}:${statusCode}:${exampleName}`;
                const entry = {
                  path,
                  method,
                  statusCode,
                  exampleName,
                  responseExample: exampleData.value,
                };
                spec._exampleRegistry.set(exampleKey, entry);
              }
            }
          );
        } else if (responseContent?.schema) {
          const resolved = resolveRefsInSchema(responseContent.schema, spec);
          if (resolved && resolved.example !== undefined) {
            const exampleKey = `responseSchemaExample:${path}:${method}:${statusCode}`;
            spec._exampleRegistry.set(exampleKey, {
              path,
              method,
              statusCode,
              exampleName: 'schemaExample',
              responseExample: resolved.example,
            });
          }
        }
      });
    });
  });
}

function generateDynamicExampleKey(exampleData) {
  if (!exampleData || typeof exampleData !== 'object') {
    return 'invalid-example';
  }

  const keyParts = ['structure'];
  Object.keys(exampleData).forEach((key) => {
    const value = exampleData[key];
    if (Array.isArray(value)) {
      keyParts.push(`${key}:array[${value.length}]`);
    } else if (value && typeof value === 'object') {
      keyParts.push(`${key}:object`);
    } else {
      keyParts.push(`${key}:${typeof value}`);
    }
  });

  return keyParts.sort().join('|');
}

function registerMockRoutes(spec) {
  if (!spec || !spec.paths) return;

  const basePath = spec._basePath || '';

  Object.entries(spec.paths).forEach(([path, pathItem]) => {
    Object.entries(pathItem).forEach(([method, operation]) => {
      if (['get', 'post', 'put', 'delete', 'patch'].includes(method)) {
        const expressPath = convertToExpressPath(path);
        const fullPath = (basePath + expressPath).replace(/\/\//g, '/');

        const routeKey = `${method}:${fullPath}`;

        if (routes.has(routeKey)) {
          console.warn(
            `Warning: Duplicate route ${routeKey} found in ${spec._filename}. Overwriting.`
          );
        }

        routes.set(routeKey, (req, res) => {
          handleDynamicMockRequest(req, res, path, method, operation, spec);
        });
      }
    });
  });
}

function convertToExpressPath(swaggerPath) {
  return swaggerPath.replace(/{([^}]+)}/g, ':$1');
}

function compileSchemaForValidation(schema, spec) {
  const resolved = resolveRefsInSchema(schema, spec);
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(resolved);
}

function resolveRefsInSchema(schema, spec) {
  if (!schema || typeof schema !== 'object') return schema;

  const clone = JSON.parse(JSON.stringify(schema));

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.$ref && typeof node.$ref === 'string') {
      const resolved = resolveRef(node.$ref, spec);
      if (resolved) {
        delete node.$ref;
        Object.assign(node, JSON.parse(JSON.stringify(resolved)));
      }
    }
    Object.keys(node).forEach((k) => {
      walk(node[k]);
    });
  }

  walk(clone);
  return clone;
}

function validateHeaders(req, operation, spec) {
  const parameters = operation.parameters || [];
  const headerParams = parameters.filter((param) => param.in === 'header');

  const errors = [];

  const corsHeaders = [
    'access-control-request-headers',
    'access-control-request-method',
    'origin',
    'access-control-allow-origin',
    'access-control-allow-methods',
    'access-control-allow-headers',
  ];

  headerParams.forEach((param) => {
    const paramName = param.name;
    const paramNameLower = paramName.toLowerCase();
    let required = param.required || false;

    if (req.method !== 'OPTIONS' && corsHeaders.includes(paramNameLower)) {
      required = false;
    }

    const headerValue = req.headers[paramNameLower];

    if (required && !headerValue) {
      const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';
      errors.push({
        code: 'HEADER_REQUIRED',
        userMessage: `Missing required header: ${paramName}`,
        systemMessage: 'Bad Request',
        detailLink: detailLink,
      });
    }

    if (headerValue && param.schema) {
      const schema = param.schema;

      if (schema.pattern) {
        const regex = new RegExp(schema.pattern);
        if (!regex.test(headerValue)) {
          const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';
          errors.push({
            code: 'HEADER_PATTERN_MISMATCH',
            userMessage: `Header '${paramName}' does not match required pattern`,
            systemMessage: 'Bad Request',
            detailLink: detailLink,
          });
        }
      }

      if (schema.minLength && headerValue.length < schema.minLength) {
        const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';
        errors.push({
          code: 'HEADER_TOO_SHORT',
          userMessage: `Header '${paramName}' is too short (minimum ${schema.minLength} characters)`,
          systemMessage: 'Bad Request',
          detailLink: detailLink,
        });
      }

      if (schema.maxLength && headerValue.length > schema.maxLength) {
        const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';
        errors.push({
          code: 'HEADER_TOO_LONG',
          userMessage: `Header '${paramName}' is too long (maximum ${schema.maxLength} characters)`,
          systemMessage: 'Bad Request',
          detailLink: detailLink,
        });
      }

      if (schema.enum && !schema.enum.includes(headerValue)) {
        const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';
        errors.push({
          code: 'HEADER_INVALID_VALUE',
          userMessage: `Header '${paramName}' has invalid value. Allowed values: ${schema.enum.join(
            ', '
          )}`,
          systemMessage: 'Bad Request',
          detailLink: detailLink,
        });
      }

      if (schema.type) {
        if (schema.type === 'integer' || schema.type === 'number') {
          if (isNaN(Number(headerValue))) {
            const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';
            errors.push({
              code: 'HEADER_INVALID_TYPE',
              userMessage: `Header '${paramName}' must be a ${schema.type}`,
              systemMessage: 'Bad Request',
              detailLink: detailLink,
            });
          }
        }
      }
    }
  });

  return errors;
}

function validateRequestBody(requestBody, schema, operation, spec) {
  const errors = [];

  if (!schema) {
    return errors;
  }

  const resolved = resolveRefsInSchema(schema, spec);
  const detailLink = spec.externalDocs?.url || 'https://t-mobile.com';

  function validateObject(data, schemaObj, path = []) {
    if (!schemaObj || typeof schemaObj !== 'object') return;

    const properties = schemaObj.properties || {};
    const required = schemaObj.required || [];

    required.forEach((fieldName) => {
      const fieldPath = [...path, fieldName].join('.');
      const fieldValue = data?.[fieldName];

      if (
        fieldValue === undefined ||
        fieldValue === null ||
        fieldValue === ''
      ) {
        const propertySchema = properties[fieldName];
        const description = propertySchema?.description || fieldName;

        errors.push({
          code: 'FIELD_REQUIRED',
          userMessage: `Missing required field: ${fieldName}`,
          systemMessage: 'Bad Request',
          detailLink: detailLink,
        });
      }
    });

    Object.entries(properties).forEach(([fieldName, fieldSchema]) => {
      const fieldValue = data?.[fieldName];
      const fieldPath = [...path, fieldName].join('.');

      if (
        (fieldValue === undefined || fieldValue === null) &&
        !required.includes(fieldName)
      ) {
        return;
      }

      if (
        (fieldValue === undefined ||
          fieldValue === null ||
          fieldValue === '') &&
        required.includes(fieldName)
      ) {
        return;
      }

      if (fieldValue !== undefined && fieldValue !== null) {
        if (fieldSchema.type === 'string') {
          if (typeof fieldValue !== 'string') {
            errors.push({
              code: 'FIELD_INVALID_TYPE',
              userMessage: `Field '${fieldName}' must be a string`,
              systemMessage: 'Bad Request',
              detailLink: detailLink,
            });
          } else {
            if (
              fieldSchema.minLength &&
              fieldValue.length < fieldSchema.minLength
            ) {
              errors.push({
                code: 'FIELD_TOO_SHORT',
                userMessage: `Field '${fieldName}' must be at least ${fieldSchema.minLength} characters long`,
                systemMessage: 'Bad Request',
                detailLink: detailLink,
              });
            }

            if (
              fieldSchema.maxLength &&
              fieldValue.length > fieldSchema.maxLength
            ) {
              errors.push({
                code: 'FIELD_TOO_LONG',
                userMessage: `Field '${fieldName}' must be at most ${fieldSchema.maxLength} characters long`,
                systemMessage: 'Bad Request',
                detailLink: detailLink,
              });
            }

            if (fieldSchema.pattern) {
              const regex = new RegExp(fieldSchema.pattern);
              if (!regex.test(fieldValue)) {
                errors.push({
                  code: 'FIELD_PATTERN_MISMATCH',
                  userMessage: `Field '${fieldName}' does not match required pattern`,
                  systemMessage: 'Bad Request',
                  detailLink: detailLink,
                });
              }
            }

            if (fieldSchema.enum && !fieldSchema.enum.includes(fieldValue)) {
              errors.push({
                code: 'FIELD_INVALID_VALUE',
                userMessage: `Field '${fieldName}' has invalid value. Allowed values: ${fieldSchema.enum.join(
                  ', '
                )}`,
                systemMessage: 'Bad Request',
                detailLink: detailLink,
              });
            }
          }
        }

        if (fieldSchema.type === 'number' || fieldSchema.type === 'integer') {
          if (typeof fieldValue !== 'number') {
            errors.push({
              code: 'FIELD_INVALID_TYPE',
              userMessage: `Field '${fieldName}' must be a ${fieldSchema.type}`,
              systemMessage: 'Bad Request',
              detailLink: detailLink,
            });
          }
        }

        if (
          fieldSchema.type === 'object' &&
          typeof fieldValue === 'object' &&
          !Array.isArray(fieldValue)
        ) {
          validateObject(fieldValue, fieldSchema, [...path, fieldName]);
        }

        if (fieldSchema.type === 'array' && Array.isArray(fieldValue)) {
          if (fieldSchema.items) {
            const itemSchema = fieldSchema.items;

            fieldValue.forEach((item, index) => {
              const itemPath = [...path, fieldName, index];

              if (itemSchema.type === 'object') {
                validateObject(item, itemSchema, itemPath);
              } else {
                if (itemSchema.type === 'string') {
                  if (typeof item !== 'string') {
                    errors.push({
                      code: 'FIELD_INVALID_TYPE',
                      userMessage: `Field '${itemPath.join(
                        '.'
                      )}' must be a string`,
                      systemMessage: 'Bad Request',
                      detailLink: detailLink,
                    });
                  } else {
                    if (
                      itemSchema.minLength &&
                      item.length < itemSchema.minLength
                    ) {
                      errors.push({
                        code: 'FIELD_TOO_SHORT',
                        userMessage: `Field '${itemPath.join(
                          '.'
                        )}' must be at least ${
                          itemSchema.minLength
                        } characters long`,
                        systemMessage: 'Bad Request',
                        detailLink: detailLink,
                      });
                    }
                    if (itemSchema.pattern) {
                      const regex = new RegExp(itemSchema.pattern);
                      if (!regex.test(item)) {
                        errors.push({
                          code: 'FIELD_PATTERN_MISMATCH',
                          userMessage: `Field '${itemPath.join(
                            '.'
                          )}' does not match required pattern`,
                          systemMessage: 'Bad Request',
                          detailLink: detailLink,
                        });
                      }
                    }
                    if (itemSchema.enum && !itemSchema.enum.includes(item)) {
                      errors.push({
                        code: 'FIELD_INVALID_VALUE',
                        userMessage: `Field '${itemPath.join(
                          '.'
                        )}' has invalid value. Allowed values: ${itemSchema.enum.join(
                          ', '
                        )}`,
                        systemMessage: 'Bad Request',
                        detailLink: detailLink,
                      });
                    }
                  }
                }
              }
            });
          }
        }
      }
    });
  }

  validateObject(requestBody, resolved);

  return errors;
}

function handleDynamicMockRequest(req, res, path, method, operation, spec) {
  let requestBody = req.body;
  let targetExampleName = null;

  if (requestBody && requestBody.example && requestBody.body) {
    targetExampleName = requestBody.example;
    requestBody = requestBody.body;
  }

  const requestedStatusCode = req.headers['x-mock-status-code'];
  const interactionId = req.headers['interaction-id'] || uuidv4();

  try {
    const headerErrors = validateHeaders(req, operation, spec);
    if (headerErrors.length > 0) {
      const opExamples =
        operation.responses?.['400']?.content?.['application/json']?.examples;
      let errorValue;

      if (opExamples && Object.keys(opExamples).length > 0) {
        const firstExampleName = Object.keys(opExamples)[0];
        const first = opExamples[firstExampleName];
        const rawExample = first?.value || first;

        // Resolve $ref if the example itself is a reference
        if (rawExample.$ref) {
          const resolvedRef = resolveRef(rawExample.$ref, spec);
          if (resolvedRef) {
            errorValue = JSON.parse(
              JSON.stringify(resolvedRef.value || resolvedRef)
            );
          } else {
            // Fallback if ref resolution fails
            errorValue = { error: headerErrors };
          }
        } else {
          errorValue = JSON.parse(JSON.stringify(rawExample));
        }

        if (errorValue && errorValue.error) {
          if (Array.isArray(errorValue.error)) {
            errorValue.error = headerErrors;
          } else {
            errorValue.error = headerErrors;
          }
        }
      } else {
        errorValue = {
          error: headerErrors,
        };
      }

      return res.status(400).json(errorValue);
    }

    const media = operation.requestBody?.content?.['application/json'];
    if (media && media.schema) {
      const schema = media.schema;
      const bodyErrors = validateRequestBody(
        requestBody,
        schema,
        operation,
        spec
      );

      if (bodyErrors.length > 0) {
        const opExamples =
          operation.responses?.['400']?.content?.['application/json']?.examples;
        let errorValue;

        if (opExamples && Object.keys(opExamples).length > 0) {
          const firstExampleName = Object.keys(opExamples)[0];
          const first = opExamples[firstExampleName];
          const rawExample = first?.value || first;

          // Resolve $ref if needed
          if (rawExample.$ref) {
            const resolvedRef = resolveRef(rawExample.$ref, spec);
            if (resolvedRef) {
              errorValue = JSON.parse(
                JSON.stringify(resolvedRef.value || resolvedRef)
              );
            } else {
              errorValue = { error: bodyErrors };
            }
          } else {
            errorValue = JSON.parse(JSON.stringify(rawExample));
          }

          if (errorValue && errorValue.error) {
            if (Array.isArray(errorValue.error)) {
              errorValue.error = bodyErrors;
            } else {
              errorValue.error = bodyErrors;
            }
          }
        } else {
          errorValue = {
            error: bodyErrors,
          };
        }

        return res.status(400).json(errorValue);
      }
    }

    const response = generateDynamicResponse(
      operation,
      requestBody,
      requestedStatusCode,
      req,
      path,
      method,
      spec,
      targetExampleName
    );

    const headers = generateDynamicHeaders(operation, req, interactionId, spec);
    Object.entries(headers).forEach(([key, value]) => {
      res.set(key, value);
    });

    res.status(response.statusCode).json(response.body);
  } catch (error) {
    res.status(500).json({
      error: 'Internal mock server error',
      message: error.message,
      interactionId,
    });
  }
}

function generateDynamicHeaders(operation, req, interactionId, spec) {
  const headers = {
    Date: new Date().toGMTString(),
    'Content-Type': 'application/json;charset=UTF-8',
    'interaction-id': interactionId,
  };

  if (req.headers['service-transaction-id']) {
    headers['service-transaction-id'] = req.headers['service-transaction-id'];
  } else {
    headers['service-transaction-id'] = uuidv4();
  }

  const responses = operation.responses || {};
  const firstResponse = Object.values(responses)[0];

  if (firstResponse?.headers) {
    Object.entries(firstResponse.headers).forEach(
      ([headerName, headerSchema]) => {
        if (headerSchema.schema) {
          let effectiveBody = req.body;
          if (req.body && req.body.example && req.body.body) {
            effectiveBody = req.body.body;
          }

          headers[headerName] = generateValueFromDynamicProperty(
            headerSchema.schema,
            headerName,
            effectiveBody,
            200,
            req,
            spec
          );
        }
      }
    );
  }

  return headers;
}

function findBestMatchingExample(operation, requestBody, responses, spec) {
  const media = operation.requestBody?.content?.['application/json'];
  if (!media?.examples) {
    return null;
  }

  // Convert request body to searchable string representation
  const requestBodyStr = JSON.stringify(requestBody).toLowerCase();

  // Extract key fields from request body for matching
  const requestFields = extractKeyFields(requestBody);

  let bestMatch = null;
  let bestMatchScore = 0;

  // Iterate through all request examples
  for (const [exampleName, reqExample] of Object.entries(media.examples)) {
    let effectiveReqExample = reqExample;
    if (effectiveReqExample.$ref) {
      const resolved = resolveRef(effectiveReqExample.$ref, spec);
      if (resolved) effectiveReqExample = resolved;
    }

    if (!effectiveReqExample?.value) continue;

    const exampleValue = effectiveReqExample.value;
    const summary = effectiveReqExample.summary || '';

    // Calculate match score based on multiple factors
    let matchScore = 0;

    // 1. Exact orderType match (highest priority)
    if (requestBody.orderType && exampleValue.orderType) {
      if (requestBody.orderType === exampleValue.orderType) {
        matchScore += 100;
      } else {
        continue; // Skip if orderType doesn't match
      }
    }

    // 2. Match key fields from request body
    const exampleFields = extractKeyFields(exampleValue);
    Object.keys(requestFields).forEach((key) => {
      if (exampleFields[key] !== undefined) {
        if (requestFields[key] === exampleFields[key]) {
          matchScore += 10;
        } else if (typeof requestFields[key] === typeof exampleFields[key]) {
          matchScore += 5;
        }
      }
    });

    // 3. Match summary keywords with request body content
    if (summary) {
      const summaryKeywords = extractKeywordsFromSummary(summary);
      summaryKeywords.forEach((keyword) => {
        if (requestBodyStr.includes(keyword.toLowerCase())) {
          matchScore += 3;
        }
      });
    }

    // 4. Structural similarity (same fields present)
    const requestKeys = Object.keys(flattenObject(requestBody));
    const exampleKeys = Object.keys(flattenObject(exampleValue));
    const commonKeys = requestKeys.filter((k) => exampleKeys.includes(k));
    matchScore += commonKeys.length * 2;

    // Update best match if this score is higher
    if (matchScore > bestMatchScore) {
      // Find corresponding response example (try exact match first, then case-insensitive)
      for (const [code, response] of Object.entries(responses)) {
        const content = response.content?.['application/json'];

        // Try exact match first
        let respExample = content?.examples?.[exampleName];

        // If no exact match, try case-insensitive match
        if (!respExample && content?.examples) {
          const exampleNameLower = exampleName.toLowerCase();
          for (const [respExName, respExValue] of Object.entries(
            content.examples
          )) {
            if (respExName.toLowerCase() === exampleNameLower) {
              respExample = respExValue;
              break;
            }
          }
        }

        if (respExample) {
          if (respExample.$ref) {
            const resolved = resolveRef(respExample.$ref, spec);
            if (resolved) respExample = resolved;
          }

          if (respExample?.value) {
            bestMatch = {
              statusCode: parseInt(code),
              responseBody: respExample.value,
              exampleName: exampleName,
              summary: summary,
            };
            bestMatchScore = matchScore;
            break;
          }
        }
      }
    }
  }

  return bestMatch;
}

function extractKeyFields(obj) {
  const fields = {};

  // Extract important fields that are commonly used for matching
  const importantFields = [
    'orderType',
    'type',
    'action',
    'offerType',
    'eligibilityType',
    'billingAccountNumber',
    'phoneNumber',
    'imei',
    'sku',
    'deviceType',
    'simType',
    'addressType',
    'zipCode',
    'areaCode',
  ];

  function traverse(current, path = []) {
    if (!current || typeof current !== 'object') return;

    Object.keys(current).forEach((key) => {
      const value = current[key];
      const fieldName = path.length > 0 ? `${path.join('.')}.${key}` : key;

      // Store important fields
      if (importantFields.includes(key)) {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean'
        ) {
          fields[key] = value;
        }
      }

      // Recursively traverse objects and arrays
      if (typeof value === 'object' && !Array.isArray(value)) {
        traverse(value, [...path, key]);
      } else if (Array.isArray(value) && value.length > 0) {
        // Check first item of array
        if (typeof value[0] === 'object') {
          traverse(value[0], [...path, key, '0']);
        }
      }
    });
  }

  traverse(obj);
  return fields;
}

function extractKeywordsFromSummary(summary) {
  // Extract meaningful keywords from summary, removing common words
  const commonWords = [
    'the',
    'a',
    'an',
    'and',
    'or',
    'but',
    'with',
    'for',
    'to',
    'of',
    'in',
    'on',
    'at',
  ];
  const words = summary
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !commonWords.includes(word));

  return words;
}

function flattenObject(obj, prefix = '') {
  const result = {};

  if (!obj || typeof obj !== 'object') {
    return result;
  }

  Object.keys(obj).forEach((key) => {
    const value = obj[key];
    const newKey = prefix ? `${prefix}.${key}` : key;

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenObject(value, newKey));
    } else if (Array.isArray(value)) {
      result[newKey] = 'array';
      if (value.length > 0 && typeof value[0] === 'object') {
        Object.assign(result, flattenObject(value[0], `${newKey}[0]`));
      }
    } else {
      result[newKey] = typeof value;
    }
  });

  return result;
}

function generateDynamicResponse(
  operation,
  requestBody,
  requestedStatusCode,
  req,
  path,
  method,
  spec,
  targetExampleName
) {
  const responses = operation.responses || {};

  if (requestedStatusCode && responses[requestedStatusCode]) {
    const response = buildDynamicResponseFromSchema(
      responses[requestedStatusCode],
      requestBody,
      parseInt(requestedStatusCode),
      req,
      path,
      method,
      spec
    );
    return {
      statusCode: parseInt(requestedStatusCode),
      body: response,
    };
  }

  if (targetExampleName) {
    for (const [code, response] of Object.entries(responses)) {
      const content = response.content?.['application/json'];
      if (content?.examples) {
        for (const [key, example] of Object.entries(content.examples)) {
          let effectiveExample = example;
          if (effectiveExample.$ref) {
            const resolved = resolveRef(effectiveExample.$ref, spec);
            if (resolved) effectiveExample = resolved;
          }

          if (
            effectiveExample &&
            effectiveExample.summary === targetExampleName
          ) {
            const statusCode = parseInt(code);
            if (effectiveExample.value) {
              return {
                statusCode,
                body: injectRequestVariablesIntoResponseExample(
                  effectiveExample.value,
                  requestBody
                ),
              };
            }
          }
        }
      }
    }

    const namedKey = `${path}:${method}:${targetExampleName}`;
    const namedExample = spec._namedExampleRegistry.get(namedKey);

    if (namedExample) {
      const statusCode = parseInt(namedExample.responseCode) || 200;
      const responseSchema = responses[statusCode.toString()];

      if (responseSchema) {
        const responseContent = responseSchema.content?.['application/json'];
        if (responseContent?.examples?.[targetExampleName]) {
          const respExEntry = responseContent.examples[targetExampleName];
          if (respExEntry && respExEntry.value) {
            return {
              statusCode,
              body: injectRequestVariablesIntoResponseExample(
                respExEntry.value,
                requestBody
              ),
            };
          }
        }

        const responseBody = buildDynamicResponseFromSchema(
          responseSchema,
          requestBody,
          statusCode,
          req,
          path,
          method,
          spec
        );
        return {
          statusCode,
          body: responseBody,
        };
      }
    }
  }

  // NEW LOGIC: Fuzzy match request body against examples using regex patterns
  if (requestBody && typeof requestBody === 'object') {
    const matchResult = findBestMatchingExample(
      operation,
      requestBody,
      responses,
      spec
    );

    if (matchResult) {
      return {
        statusCode: matchResult.statusCode,
        body: injectRequestVariablesIntoResponseExample(
          matchResult.responseBody,
          requestBody
        ),
      };
    }
  }

  if (requestBody && typeof requestBody === 'object') {
    const exampleKey = generateDynamicExampleKey(requestBody);
    const matchedExample = spec._exampleRegistry.get(exampleKey);

    if (matchedExample) {
      const statusCode = parseInt(matchedExample.responseCode) || 200;
      const responseSchema = responses[statusCode.toString()];

      if (responseSchema) {
        const responseBody = buildDynamicResponseFromSchema(
          responseSchema,
          requestBody,
          statusCode,
          req,
          path,
          method,
          spec
        );
        return {
          statusCode,
          body: responseBody,
        };
      }
    }
  }

  const successCode =
    Object.keys(responses).find((code) => code.startsWith('2')) ||
    Object.keys(responses)[0] ||
    '200';

  const responseBody = buildDynamicResponseFromSchema(
    responses[successCode],
    requestBody,
    parseInt(successCode),
    req,
    path,
    method,
    spec
  );

  return {
    statusCode: parseInt(successCode),
    body: responseBody,
  };
}

function buildDynamicResponseFromSchema(
  responseSchema,
  requestBody,
  statusCode,
  req,
  path,
  method,
  spec
) {
  if (!responseSchema) {
    return generateDynamicDefaultResponse(statusCode, req);
  }

  const contentTypes = Object.keys(responseSchema.content || {});
  const contentType =
    contentTypes.find((ct) => ct.includes('json')) || contentTypes[0];

  if (!contentType || !responseSchema.content[contentType]) {
    return generateDynamicDefaultResponse(statusCode, req);
  }

  const content = responseSchema.content[contentType];

  if (content.examples && Object.keys(content.examples).length > 0) {
    const exampleName = Object.keys(content.examples)[0];
    const exampleEntry = content.examples[exampleName];

    if (exampleEntry && exampleEntry.value) {
      return injectRequestVariablesIntoResponseExample(
        exampleEntry.value,
        requestBody
      );
    }
  }

  if (content.schema) {
    const resolved = resolveRefsInSchema(content.schema, spec);
    if (resolved && resolved.example !== undefined) {
      return resolved.example;
    }
    return generateFromDynamicSchema(
      content.schema,
      requestBody,
      statusCode,
      req,
      spec
    );
  }

  return generateDynamicDefaultResponse(statusCode, req);
}

function findValueInObject(obj, key, visited = new WeakSet()) {
  if (!obj || typeof obj !== 'object' || visited.has(obj)) {
    return undefined;
  }
  visited.add(obj);

  if (obj.hasOwnProperty(key)) {
    return obj[key];
  }

  for (const k in obj) {
    if (obj.hasOwnProperty(k)) {
      const value = obj[k];
      if (typeof value === 'object' && value !== null) {
        const found = findValueInObject(value, key, visited);
        if (found !== undefined) {
          return found;
        }
      }
    }
  }

  return undefined;
}

function injectRequestVariablesIntoResponseExample(
  responseExample,
  requestBody
) {
  if (!responseExample || typeof responseExample !== 'object')
    return responseExample;

  function walk(respNode, reqBody, arrayIndex) {
    if (Array.isArray(respNode)) {
      return respNode.map((item, idx) => walk(item, reqBody, idx));
    }

    if (respNode && typeof respNode === 'object') {
      const result = {};
      Object.keys(respNode).forEach((key) => {
        const respVal = respNode[key];

        let foundValue = findValueInObject(reqBody, key);

        if (foundValue === undefined) {
          foundValue = findValueInObject(reqBody, key + 's');
        }

        if (
          foundValue !== undefined &&
          Array.isArray(foundValue) &&
          typeof arrayIndex === 'number'
        ) {
          if (!Array.isArray(respVal)) {
            foundValue = foundValue[arrayIndex];
          }
        }

        if (foundValue !== undefined && typeof foundValue !== 'object') {
          result[key] = foundValue;
        } else if (
          foundValue !== undefined &&
          typeof foundValue === 'object' &&
          typeof respVal === 'object'
        ) {
          result[key] = walk(respVal, foundValue);
        } else if (typeof respVal === 'object' && respVal !== null) {
          result[key] = walk(respVal, reqBody, arrayIndex);
        } else {
          result[key] = respVal;
        }
      });
      return result;
    }

    if (typeof respNode === 'string' && isVariableToken(respNode)) {
      return respNode;
    }

    return respNode;
  }

  try {
    const cloned = JSON.parse(JSON.stringify(responseExample));
    return walk(cloned, requestBody);
  } catch (e) {
    return responseExample;
  }
}

function generateFromDynamicSchema(schema, requestBody, statusCode, req, spec) {
  if (schema.$ref) {
    const resolved = resolveRef(schema.$ref, spec);
    if (resolved) {
      return generateFromDynamicSchema(
        resolved,
        requestBody,
        statusCode,
        req,
        spec
      );
    }
  }

  if (schema.oneOf && schema.oneOf.length > 0) {
    return generateFromDynamicSchema(
      schema.oneOf[0],
      requestBody,
      statusCode,
      req,
      spec
    );
  }

  if (schema.anyOf && schema.anyOf.length > 0) {
    return generateFromDynamicSchema(
      schema.anyOf[0],
      requestBody,
      statusCode,
      req,
      spec
    );
  }

  if (!schema || (!schema.properties && schema.type !== 'array')) {
    return generateDynamicDefaultResponse(statusCode, req);
  }

  if (schema.type === 'array') {
    if (schema.items) {
      const item = generateValueFromDynamicProperty(
        schema.items,
        'item',
        requestBody,
        statusCode,
        req,
        spec
      );
      return [item];
    }
    return [];
  }

  const result = {};

  if (schema.properties) {
    Object.entries(schema.properties).forEach(([key, prop]) => {
      result[key] = generateValueFromDynamicProperty(
        prop,
        key,
        requestBody,
        statusCode,
        req,
        spec
      );
    });
  }

  return result;
}

function generateValueFromDynamicProperty(
  prop,
  key,
  requestBody,
  statusCode,
  req,
  spec
) {
  if (prop.$ref) {
    const resolved = resolveRef(prop.$ref, spec);
    if (resolved) {
      return generateValueFromDynamicProperty(
        resolved,
        key,
        requestBody,
        statusCode,
        req,
        spec
      );
    }
  }

  if (prop.example !== undefined) {
    return prop.example;
  }

  if (requestBody && requestBody[key] !== undefined) {
    if (prop.type === 'string' && typeof requestBody[key] === 'string') {
      return requestBody[key];
    } else if (
      (prop.type === 'number' || prop.type === 'integer') &&
      typeof requestBody[key] === 'number'
    ) {
      return requestBody[key];
    } else if (
      prop.type === 'boolean' &&
      typeof requestBody[key] === 'boolean'
    ) {
      return requestBody[key];
    }
  }

  switch (prop.type) {
    case 'object':
      if (prop.properties) {
        const objResult = {};
        Object.entries(prop.properties).forEach(([objKey, objProp]) => {
          objResult[objKey] = generateValueFromDynamicProperty(
            objProp,
            objKey,
            requestBody,
            statusCode,
            req,
            spec
          );
        });
        return objResult;
      }
      return {};

    case 'array':
      if (prop.items) {
        const item = generateValueFromDynamicProperty(
          prop.items,
          key,
          requestBody,
          statusCode,
          req,
          spec
        );
        return [item];
      }
      return [];

    case 'string':
      if (prop.format === 'date-time') {
        return new Date().toISOString();
      }
      if (prop.format === 'date') {
        return new Date().toISOString().split('T')[0];
      }
      if (prop.format === 'uuid') {
        return uuidv4();
      }
      if (prop.enum && prop.enum.length > 0) {
        return prop.enum[0];
      }
      if (key.toLowerCase().includes('id')) return uuidv4();
      if (key.toLowerCase().includes('email')) return 'user@example.com';
      if (key.toLowerCase().includes('phone')) return '+1234567890';
      if (key.toLowerCase().includes('name')) return `Sample ${key}`;
      if (key.toLowerCase().includes('description'))
        return `Description for ${key}`;
      return `value-${key}`;

    case 'number':
    case 'integer':
      return prop.minimum || prop.default || 1;

    case 'boolean':
      return prop.default || true;

    default:
      return null;
  }
}

function resolveRef(ref, spec) {
  if (!ref || !ref.startsWith('#/')) return null;

  try {
    const path = ref.substring(2).split('/');
    let current = spec;

    for (const segment of path) {
      if (current && current[segment] !== undefined) {
        current = current[segment];
      } else {
        return null;
      }
    }

    return current;
  } catch (error) {
    return null;
  }
}

function generateDynamicDefaultResponse(statusCode, req) {
  if (statusCode >= 400) {
    return {
      error: {
        code: `MOCK_${statusCode}`,
        message: `Error response for status ${statusCode}`,
        timestamp: new Date().toISOString(),
        path: req.path,
      },
    };
  }

  return {
    id: uuidv4(),
    status: 'SUCCESS',
    timestamp: new Date().toISOString(),
    message: 'Mock response generated successfully',
  };
}

module.exports = app;