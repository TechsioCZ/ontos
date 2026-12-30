import { defineService } from 'e2e';

export const mailbox = defineService({
  async *start() {
    yield { url: 'http://127.0.0.1:4010' };
  },
});
