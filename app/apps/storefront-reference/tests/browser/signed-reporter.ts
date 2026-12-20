import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { retailCase, businessCase } from './signed-inputs.ts';

export default class SignedReporter implements Reporter {
  private readonly passed: string[] = [];
  private invalid = false;
  onTestEnd(item: TestCase, result: TestResult) {
    if (result.status === 'passed') {
      this.passed.push(item.title);
    } else {
      this.invalid = true;
    }
  }
  onEnd(result: FullResult) {
    const complete =
      result.status === 'passed' &&
      !this.invalid &&
      this.passed.length === 2 &&
      this.passed.includes(retailCase) &&
      this.passed.includes(businessCase);
    for (const name of [retailCase, businessCase]) {
      process.stdout.write(`${complete ? 'PASS' : 'FAIL'} ${name}\n`);
    }
    if (!complete) {
      process.exitCode = 1;
    }
  }
}
