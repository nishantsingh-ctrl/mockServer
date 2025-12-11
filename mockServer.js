const express = require("express");
const cors = require("cors");
const bodyParser = require("body-parser");
const { v4: uuidv4 } = require("uuid");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");

const app = express();
const port = 4001;

let spec = null;
const routes = new Map();
const exampleRegistry = new Map();

const VARIABLE_REGEX = /^\{\{.+\}\}$/;
const isVariableToken = (value) =>
  typeof value === "string" && VARIABLE_REGEX.test(value.trim());

app.use(cors());
app.use(
  bodyParser.json({
    limit: "50mb",
    verify: (req, res, buf) => {
      try {
        if (buf && buf.length) JSON.parse(buf);
      } catch (e) {
        res.status(400).json({
          error: "Invalid JSON in request body",
          message: e.message,
        });
        throw e;
      }
    },
  })
);
app.use(bodyParser.urlencoded({ limit: "50mb", extended: true }));

app.post("/mock/configure", (req, res) => {
  try {
    if (!req.body || Object.keys(req.body).length === 0) {
      return res.status(400).json({
        success: false,
        error: "Empty request body. Please provide a valid Swagger specification.",
      });
    }

    spec = req.body;

    if (!spec || !spec.paths) {
      return res.status(400).json({
        success: false,
        error: 'Invalid Swagger specification: missing "paths" object',
      });
    }

    buildExampleRegistry();
    registerMockRoutes();

    res.json({
      success: true,
      message: "Mock server configured successfully",
      routes: routes.size,
      examples: exampleRegistry.size,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Configuration failed",
      message: error.message,
    });
  }
});

app.use((req, res, next) => {
  if (req.path === "/mock/configure") {
    return next();
  }

  const routeKey = `${req.method.toLowerCase()}:${req.path}`;
  const handler = routes.get(routeKey);

  if (handler) {
    return handler(req, res);
  }

  const matched = matchRoute(req.method.toLowerCase(), req.path);
  if (matched) {
    return matched.handler(req, res);
  }

  res.status(404).json({
    error: "Route not found",
    path: req.path,
    method: req.method,
    configured: !!spec,
  });
});

function matchRoute(method, path) {
  for (const [routeKey, handler] of routes.entries()) {
    const [routeMethod, routePath] = routeKey.split(":");

    if (routeMethod !== method) continue;

    const pattern =
      "^" + routePath.replace(/\//g, "\\/").replace(/:[^/]+/g, "([^/]+)") + "$";
    const regex = new RegExp(pattern);

    if (regex.test(path)) {
      return { handler };
    }
  }
  return null;
}

function buildExampleRegistry() {
  exampleRegistry.clear();
  if (!spec.paths) return;

  Object.entries(spec.paths).forEach(([path, pathItem]) => {
    Object.entries(pathItem).forEach(([method, operation]) => {
      if (!["get", "post", "put", "delete", "patch"].includes(method)) return;

      const requestContent = operation.requestBody?.content;
      if (requestContent) {
        Object.entries(requestContent).forEach(([contentType, content]) => {
          if (content.examples) {
            Object.entries(content.examples).forEach(
              ([exampleName, exampleData]) => {
                if (exampleData && typeof exampleData === "object") {
                  const exampleValue = exampleData.value || exampleData;
                  if (exampleValue && typeof exampleValue === "object") {
                    const exampleKey = generateDynamicExampleKey(exampleValue);
                    exampleRegistry.set(exampleKey, {
                      path,
                      method,
                      exampleName,
                      contentType,
                      responseCode: exampleData["x-responseCode"] || "200",
                      requestExample: exampleValue,
                    });
                  }
                }
              }
            );
          }
        });
      }

      const responses = operation.responses || {};
      Object.entries(responses).forEach(([statusCode, response]) => {
        const responseContent = response.content?.["application/json"];
        if (responseContent?.examples) {
          Object.entries(responseContent.examples).forEach(
            ([exampleName, exampleData]) => {
              if (exampleData && exampleData.value) {
                const exampleKey = `response:${path}:${method}:${statusCode}:${exampleName}`;
                exampleRegistry.set(exampleKey, {
                  path,
                  method,
                  statusCode,
                  exampleName,
                  responseExample: exampleData.value,
                });
              }
            }
          );
        } else if (responseContent?.schema) {
          const resolved = resolveRefsInSchema(responseContent.schema);
          if (resolved && resolved.example !== undefined) {
            const exampleKey = `responseSchemaExample:${path}:${method}:${statusCode}`;
            exampleRegistry.set(exampleKey, {
              path,
              method,
              statusCode,
              exampleName: "schemaExample",
              responseExample: resolved.example,
            });
          }
        }
      });
    });
  });
}

function generateDynamicExampleKey(exampleData) {
  if (!exampleData || typeof exampleData !== "object") {
    return "invalid-example";
  }

  const keyParts = ['structure'];
  Object.keys(exampleData).forEach((key) => {
    const value = exampleData[key];
    if (Array.isArray(value)) {
      keyParts.push(`${key}:array[${value.length}]`);
    } else if (value && typeof value === "object") {
      keyParts.push(`${key}:object`);
    } else {
      keyParts.push(`${key}:${typeof value}`);
    }
  });

  return keyParts.sort().join('|');
}

function registerMockRoutes() {
  if (!spec || !spec.paths) return;
  routes.clear();

  Object.entries(spec.paths).forEach(([path, pathItem]) => {
    Object.entries(pathItem).forEach(([method, operation]) => {
      if (["get", "post", "put", "delete", "patch"].includes(method)) {
        const expressPath = convertToExpressPath(path);
        const routeKey = `${method}:${expressPath}`;

        routes.set(routeKey, (req, res) => {
          handleDynamicMockRequest(req, res, path, method, operation);
        });
      }
    });
  });
}

function convertToExpressPath(swaggerPath) {
  return swaggerPath.replace(/{([^}]+)}/g, ":$1");
}

function resolveRefsInSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;

  const clone = JSON.parse(JSON.stringify(schema));

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.$ref && typeof node.$ref === "string") {
      const resolved = resolveRef(node.$ref);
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

function validateHeaders(req, operation) {
  const parameters = operation.parameters || [];
  const headerParams = parameters.filter((param) => param.in === "header");
  
  const errors = [];
  
  const corsHeaders = [
    'access-control-request-headers',
    'access-control-request-method',
    'origin',
    'access-control-allow-origin',
    'access-control-allow-methods',
    'access-control-allow-headers'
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
      const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
      errors.push({
        code: "HEADER_REQUIRED",
        userMessage: `Missing required header: ${paramName}`,
        systemMessage: "Bad Request",
        detailLink: detailLink
      });
    }
    
    if (headerValue && param.schema) {
      const schema = param.schema;
      
      if (schema.pattern) {
        const regex = new RegExp(schema.pattern);
        if (!regex.test(headerValue)) {
          const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
          errors.push({
            code: "HEADER_PATTERN_MISMATCH",
            userMessage: `Header '${paramName}' does not match required pattern`,
            systemMessage: "Bad Request",
            detailLink: detailLink
          });
        }
      }
      
      if (schema.minLength && headerValue.length < schema.minLength) {
        const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
        errors.push({
          code: "HEADER_TOO_SHORT",
          userMessage: `Header '${paramName}' is too short (minimum ${schema.minLength} characters)`,
          systemMessage: "Bad Request",
          detailLink: detailLink
        });
      }
      
      if (schema.maxLength && headerValue.length > schema.maxLength) {
        const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
        errors.push({
          code: "HEADER_TOO_LONG",
          userMessage: `Header '${paramName}' is too long (maximum ${schema.maxLength} characters)`,
          systemMessage: "Bad Request",
          detailLink: detailLink
        });
      }
      
      if (schema.enum && !schema.enum.includes(headerValue)) {
        const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
        errors.push({
          code: "HEADER_INVALID_VALUE",
          userMessage: `Header '${paramName}' has invalid value. Allowed values: ${schema.enum.join(", ")}`,
          systemMessage: "Bad Request",
          detailLink: detailLink
        });
      }
      
      if (schema.type) {
        if (schema.type === "integer" || schema.type === "number") {
          if (isNaN(Number(headerValue))) {
            const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
            errors.push({
              code: "HEADER_INVALID_TYPE",
              userMessage: `Header '${paramName}' must be a ${schema.type}`,
              systemMessage: "Bad Request",
              detailLink: detailLink
            });
          }
        }
      }
    }
  });
  
  return errors;
}

function validateRequestBody(requestBody, schema, operation) {
  const errors = [];
  console.log("requestBody will be checked", requestBody);
  console.log("operation", operation);
  if (!schema) {
    return errors;
  }
  
  const resolved = resolveRefsInSchema(schema);
  // console.log("resolved", resolved);
  const detailLink = spec.externalDocs?.url || "https://t-mobile.com";
  
  function validateObject(data, schemaObj, path = []) {
    if (!schemaObj || typeof schemaObj !== 'object') return;
    
    const properties = schemaObj.properties || {};
    const required = schemaObj.required || [];
    
    required.forEach(fieldName => {
      const fieldPath = [...path, fieldName].join('.');
      const fieldValue = data?.[fieldName];
      
      if (fieldValue === undefined || fieldValue === null || fieldValue === '') {
        const propertySchema = properties[fieldName];
        const description = propertySchema?.description || fieldName;
        
        errors.push({
          code: "FIELD_REQUIRED",
          userMessage: `Missing required field: ${fieldName}`,
          systemMessage: "Bad Request",
          detailLink: detailLink
        });
      }
    });
    
    Object.entries(properties).forEach(([fieldName, fieldSchema]) => {
      const fieldValue = data?.[fieldName];
      const fieldPath = [...path, fieldName].join('.');
      
      if ((fieldValue === undefined || fieldValue === null) && !required.includes(fieldName)) {
        return;
      }
      
      if ((fieldValue === undefined || fieldValue === null || fieldValue === '') && required.includes(fieldName)) {
        return;
      }
      
      if (fieldValue !== undefined && fieldValue !== null) {
        if (fieldSchema.type === 'string') {
          if (typeof fieldValue !== 'string') {
            errors.push({
              code: "FIELD_INVALID_TYPE",
              userMessage: `Field '${fieldName}' must be a string`,
              systemMessage: "Bad Request",
              detailLink: detailLink
            });
          } else {
            if (fieldSchema.minLength && fieldValue.length < fieldSchema.minLength) {
              errors.push({
                code: "FIELD_TOO_SHORT",
                userMessage: `Field '${fieldName}' must be at least ${fieldSchema.minLength} characters long`,
                systemMessage: "Bad Request",
                detailLink: detailLink
              });
            }
            
            if (fieldSchema.maxLength && fieldValue.length > fieldSchema.maxLength) {
              errors.push({
                code: "FIELD_TOO_LONG",
                userMessage: `Field '${fieldName}' must be at most ${fieldSchema.maxLength} characters long`,
                systemMessage: "Bad Request",
                detailLink: detailLink
              });
            }
            
            if (fieldSchema.pattern) {
              const regex = new RegExp(fieldSchema.pattern);
              if (!regex.test(fieldValue)) {
                errors.push({
                  code: "FIELD_PATTERN_MISMATCH",
                  userMessage: `Field '${fieldName}' does not match required pattern`,
                  systemMessage: "Bad Request",
                  detailLink: detailLink
                });
              }
            }
            
            if (fieldSchema.enum && !fieldSchema.enum.includes(fieldValue)) {
              errors.push({
                code: "FIELD_INVALID_VALUE",
                userMessage: `Field '${fieldName}' has invalid value. Allowed values: ${fieldSchema.enum.join(", ")}`,
                systemMessage: "Bad Request",
                detailLink: detailLink
              });
            }
          }
        }
        
        if (fieldSchema.type === 'number' || fieldSchema.type === 'integer') {
          if (typeof fieldValue !== 'number') {
            errors.push({
              code: "FIELD_INVALID_TYPE",
              userMessage: `Field '${fieldName}' must be a ${fieldSchema.type}`,
              systemMessage: "Bad Request",
              detailLink: detailLink
            });
          }
        }
        
        if (fieldSchema.type === 'object' && typeof fieldValue === 'object' && !Array.isArray(fieldValue)) {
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
                // Validate primitive types in array
                if (itemSchema.type === 'string') {
                  if (typeof item !== 'string') {
                    errors.push({
                      code: "FIELD_INVALID_TYPE",
                      userMessage: `Field '${itemPath.join('.')}' must be a string`,
                      systemMessage: "Bad Request",
                      detailLink: detailLink
                    });
                  } else {
                    if (itemSchema.minLength && item.length < itemSchema.minLength) {
                      errors.push({
                        code: "FIELD_TOO_SHORT",
                        userMessage: `Field '${itemPath.join('.')}' must be at least ${itemSchema.minLength} characters long`,
                        systemMessage: "Bad Request",
                        detailLink: detailLink
                      });
                    }
                    if (itemSchema.pattern) {
                      const regex = new RegExp(itemSchema.pattern);
                      if (!regex.test(item)) {
                        errors.push({
                          code: "FIELD_PATTERN_MISMATCH",
                          userMessage: `Field '${itemPath.join('.')}' does not match required pattern`,
                          systemMessage: "Bad Request",
                          detailLink: detailLink
                        });
                      }
                    }
                    if (itemSchema.enum && !itemSchema.enum.includes(item)) {
                      errors.push({
                        code: "FIELD_INVALID_VALUE",
                        userMessage: `Field '${itemPath.join('.')}' has invalid value. Allowed values: ${itemSchema.enum.join(", ")}`,
                        systemMessage: "Bad Request",
                        detailLink: detailLink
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

function handleDynamicMockRequest(req, res, path, method, operation) {
  const requestBody = req.body;
  const requestedStatusCode = req.headers["x-mock-status-code"];
  const interactionId = req.headers["interaction-id"] || uuidv4();
  
  try {
    const headerErrors = validateHeaders(req, operation);
    if (headerErrors.length > 0) {
      const opExamples =
        operation.responses?.["400"]?.content?.["application/json"]?.examples;
      let errorValue;
      
      if (opExamples && Object.keys(opExamples).length > 0) {
        const firstExampleName = Object.keys(opExamples)[0];
        const first = opExamples[firstExampleName];
        errorValue = first?.value || first;
        
        if (errorValue && errorValue.error) {
          errorValue.error = headerErrors;
        }
      } else {
        errorValue = {
          error: headerErrors,
        };
      }
      
      return res.status(400).json(errorValue);
    }
    
    const media = operation.requestBody?.content?.["application/json"];
    if (media && media.schema) {
      const schema = media.schema;
      const bodyErrors = validateRequestBody(requestBody, schema, operation);
      
      if (bodyErrors.length > 0) {
        const opExamples =
          operation.responses?.["400"]?.content?.["application/json"]?.examples;
        let errorValue;
        
        if (opExamples && Object.keys(opExamples).length > 0) {
          const firstExampleName = Object.keys(opExamples)[0];
          const first = opExamples[firstExampleName];
          errorValue = first?.value || first;
          
          if (errorValue && errorValue.error) {
            errorValue.error = bodyErrors;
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
      method
    );

    // console.log("response here", response);

    const headers = generateDynamicHeaders(operation, req, interactionId);
    Object.entries(headers).forEach(([key, value]) => {
      res.set(key, value);
    });

    res.status(response.statusCode).json(response.body);
  } catch (error) {
    res.status(500).json({
      error: "Internal mock server error",
      message: error.message,
      interactionId,
    });
  }
}

function generateDynamicHeaders(operation, req, interactionId) {
  const headers = {
    Date: new Date().toGMTString(),
    "Content-Type": "application/json;charset=UTF-8",
    "interaction-id": interactionId,
  };

  if (req.headers["service-transaction-id"]) {
    headers["service-transaction-id"] = req.headers["service-transaction-id"];
  } else {
    headers["service-transaction-id"] = uuidv4();
  }

  const responses = operation.responses || {};
  const firstResponse = Object.values(responses)[0];

  if (firstResponse?.headers) {
    Object.entries(firstResponse.headers).forEach(([headerName, headerSchema]) => {
      if (headerSchema.schema) {
        headers[headerName] = generateValueFromDynamicProperty(
          headerSchema.schema,
          headerName,
          req.body,
          200
        );
      }
    });
  }

  return headers;
}

function generateDynamicResponse(
  operation,
  requestBody,
  requestedStatusCode,
  req,
  path,
  method
) {
  const responses = operation.responses || {};
  console.log("responses here 2", responses);
  if (requestedStatusCode && responses[requestedStatusCode]) {
    const response = buildDynamicResponseFromSchema(
      responses[requestedStatusCode],
      requestBody,
      parseInt(requestedStatusCode),
      req,
      path,
      method
    );
    return {
      statusCode: parseInt(requestedStatusCode),
      body: response,
    };
  }

  if (requestBody && typeof requestBody === "object") {
    const exampleKey = generateDynamicExampleKey(requestBody);
    const matchedExample = exampleRegistry.get(exampleKey);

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
          method
        );
        return {
          statusCode,
          body: responseBody,
        };
      }
    }
  }

  const successCode =
    Object.keys(responses).find((code) => code.startsWith("2")) ||
    Object.keys(responses)[0] ||
    "200";

  const responseBody = buildDynamicResponseFromSchema(
    responses[successCode],
    requestBody,
    parseInt(successCode),
    req,
    path,
    method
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
  method
) {
  console.log("responseSchema here", responseSchema);
  console.log("requestBody here", requestBody);
  if (!responseSchema) {
    return generateDynamicDefaultResponse(statusCode, req);
  }

  const contentTypes = Object.keys(responseSchema.content || {});
  const contentType =
    contentTypes.find((ct) => ct.includes("json")) || contentTypes[0];

  if (!contentType || !responseSchema.content[contentType]) {
    console.log("contentType here");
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
    const resolved = resolveRefsInSchema(content.schema);
    if (resolved && resolved.example !== undefined) {
      return resolved.example;
    }
    return generateFromDynamicSchema(
      content.schema,
      requestBody,
      statusCode,
      req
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

function injectRequestVariablesIntoResponseExample(responseExample, requestBody) {
  if (!responseExample || typeof responseExample !== "object") return responseExample;
  
  function walk(respNode, reqBody, arrayIndex) {
    if (Array.isArray(respNode)) {
      return respNode.map((item, idx) => walk(item, reqBody, idx));
    }
    
    if (respNode && typeof respNode === "object") {
      const result = {};
      Object.keys(respNode).forEach((key) => {
        const respVal = respNode[key];
        
        let foundValue = findValueInObject(reqBody, key);
        
        if (foundValue === undefined) {
          foundValue = findValueInObject(reqBody, key + 's');
        }

        if (foundValue !== undefined && Array.isArray(foundValue) && typeof arrayIndex === 'number') {
          if (!Array.isArray(respVal)) {
            foundValue = foundValue[arrayIndex];
          }
        }
        
        if (foundValue !== undefined && typeof foundValue !== 'object') {
          result[key] = foundValue;
        }
        else if (foundValue !== undefined && typeof foundValue === 'object' && typeof respVal === 'object') {
          result[key] = walk(respVal, foundValue);
        }
        else if (typeof respVal === 'object' && respVal !== null) {
          result[key] = walk(respVal, reqBody, arrayIndex);
        }
        else {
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

function generateFromDynamicSchema(schema, requestBody, statusCode, req) {
  if (schema.$ref) {
    const resolved = resolveRef(schema.$ref);
    if (resolved) {
      return generateFromDynamicSchema(resolved, requestBody, statusCode, req);
    }
  }

  if (schema.oneOf && schema.oneOf.length > 0) {
    return generateFromDynamicSchema(
      schema.oneOf[0],
      requestBody,
      statusCode,
      req
    );
  }

  if (schema.anyOf && schema.anyOf.length > 0) {
    return generateFromDynamicSchema(
      schema.anyOf[0],
      requestBody,
      statusCode,
      req
    );
  }

  if (!schema || (!schema.properties && schema.type !== "array")) {
    return generateDynamicDefaultResponse(statusCode, req);
  }

  if (schema.type === "array") {
    if (schema.items) {
      const item = generateValueFromDynamicProperty(
        schema.items,
        "item",
        requestBody,
        statusCode,
        req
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
        req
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
  req
) {
  if (prop.$ref) {
    const resolved = resolveRef(prop.$ref);
    if (resolved) {
      return generateValueFromDynamicProperty(
        resolved,
        key,
        requestBody,
        statusCode,
        req
      );
    }
  }

  if (prop.example !== undefined) {
    return prop.example;
  }

  if (requestBody && requestBody[key] !== undefined) {
    if (prop.type === "string" && typeof requestBody[key] === "string") {
      return requestBody[key];
    } else if (
      (prop.type === "number" || prop.type === "integer") &&
      typeof requestBody[key] === "number"
    ) {
      return requestBody[key];
    } else if (
      prop.type === "boolean" &&
      typeof requestBody[key] === "boolean"
    ) {
      return requestBody[key];
    }
  }

  switch (prop.type) {
    case "object":
      if (prop.properties) {
        const objResult = {};
        Object.entries(prop.properties).forEach(([objKey, objProp]) => {
          objResult[objKey] = generateValueFromDynamicProperty(
            objProp,
            objKey,
            requestBody,
            statusCode,
            req
          );
        });
        return objResult;
      }
      return {};

    case "array":
      if (prop.items) {
        const item = generateValueFromDynamicProperty(
          prop.items,
          key,
          requestBody,
          statusCode,
          req
        );
        return [item];
      }
      return [];

    case "string":
      if (prop.format === "date-time") {
        return new Date().toISOString();
      }
      if (prop.format === "date") {
        return new Date().toISOString().split("T")[0];
      }
      if (prop.format === "uuid") {
        return uuidv4();
      }
      if (prop.enum && prop.enum.length > 0) {
        return prop.enum[0];
      }
      if (key.toLowerCase().includes("id")) return uuidv4();
      if (key.toLowerCase().includes("email")) return "user@example.com";
      if (key.toLowerCase().includes("phone")) return "+1234567890";
      if (key.toLowerCase().includes("name")) return `Sample ${key}`;
      if (key.toLowerCase().includes("description"))
        return `Description for ${key}`;
      return `value-${key}`;

    case "number":
    case "integer":
      return prop.minimum || prop.default || 1;

    case "boolean":
      return prop.default || true;

    default:
      return null;
  }
}

function resolveRef(ref) {
  if (!ref || !ref.startsWith("#/")) return null;

  try {
    const path = ref.substring(2).split("/");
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
    status: "SUCCESS",
    timestamp: new Date().toISOString(),
    message: "Mock response generated successfully",
  };
}

app.listen(port, "0.0.0.0", () => {
  console.log(`server running on port ${port}`);
});

module.exports = app;