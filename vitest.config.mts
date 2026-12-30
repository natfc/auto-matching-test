import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Dates are interpreted in local time: pin the zone so results don't depend
    // on the machine (Paris also has a daylight saving switch to test against).
    env: { TZ: 'Europe/Paris' },
    include: ['src/**/*.test.ts'],
  },
});
