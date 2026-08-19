/**
 * Integration test for the web channel's single reach-in: the self-registration
 * import in the `src/channels/index.ts` barrel. Importing the barrel runs web.ts's
 * top-level `registerChannelAdapter('web', …)`; without the import the channel is
 * silently absent.
 *
 * Behavior, not structural: it imports the real barrel and asserts the registry
 * actually contains the channel. This reflects what happens at host boot — if the
 * `import './web.js';` line is deleted, or the barrel fails to evaluate for any
 * reason (so the channel genuinely would not register), this goes red. A structural
 * check of the import line would falsely pass in that second case.
 *
 * web is a native adapter talking to a browser client over a localhost WebSocket
 * (`ws`). Importing the barrel is safe: registration is a pure top-level call and
 * web.ts binds a port only inside setup() (run at host startup), never at import.
 */
import { describe, it, expect } from 'vitest';

import { getRegisteredChannelNames } from './channel-registry.js';
import './index.js'; // the real barrel — triggers every channel's self-registration

describe('web channel registration', () => {
  it('registers web via the channel barrel', () => {
    expect(getRegisteredChannelNames()).toContain('web');
  });
});
