// Test support only. Production routing with no installed guard is refused; a test that exercises routing without a
// guard opts out explicitly by importing this file. No connector module imports it (see auto-reconnect-routing.test.mjs).
import { allowUngatedRoutingForTests } from './auto-reconnect.mjs';
allowUngatedRoutingForTests();
