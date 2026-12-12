import type { AdapterOptions } from '@iobroker/adapter-core';
import { Tasker } from './lib/adapter';

if (require.main !== module) {
    module.exports = (options?: Partial<AdapterOptions>) => new Tasker(options);
} else {
    new Tasker();
}
