'use strict';

const { createResponse } = require('./http');

function createControllerResponse() {
  const response = createResponse();
  response.statusCalls = [];
  response.sent = [];
  response.redirects = [];
  response.jsonCalls = [];
  response.query = {};

  const status = response.status;
  response.status = code => {
    response.statusCalls.push(code);
    return status.call(response, code);
  };
  response.send = value => {
    response.sent.push(value);
    return response;
  };
  response.redirect = location => {
    response.redirects.push(location);
    return response;
  };
  response.json = value => {
    response.jsonCalls.push(value);
    return response;
  };
  response.get = name => response.query[name];

  return response;
}

module.exports = { createControllerResponse };
