"use strict";
var import_adapter = require("./lib/adapter");
if (require.main !== module) {
  module.exports = (options) => new import_adapter.Tasker(options);
} else {
  new import_adapter.Tasker();
}
//# sourceMappingURL=main.js.map
