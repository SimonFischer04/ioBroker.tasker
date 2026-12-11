const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Use a released controller with a working first-install database setup.
tests.integration(path.join(__dirname, '..'), { controllerVersion: '7.2.5' });
