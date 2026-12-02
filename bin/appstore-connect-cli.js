#!/usr/bin/env node
import { CliError, formatFailure } from '../lib/errors.js';

const args = process.argv.slice(2);
const endOptions = args.indexOf('--');
const options = endOptions < 0 ? args : args.slice(0, endOptions);
const human = options.includes('--human') || options.includes('--table');

function report(error) {
  const failure = formatFailure(error, { human });
  process.stderr.write(failure.text + '\n');
  process.exitCode = failure.exitCode;
}

process.stdout.on('error', error => {
  if (error.code === 'EPIPE') process.exit(0);
  report(new CliError('FILE_ERROR', '无法写入标准输出。'));
});
try {
  const { main } = await import('../lib/cli.js');
  await main(args);
} catch (error) {
  report(error);
}
