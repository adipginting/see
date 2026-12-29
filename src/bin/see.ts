#!/usr/bin/env node
import 'reflect-metadata';
import { main } from '../cli.ts';
import { log } from '../log.ts';

main(process.argv.slice(2)).catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, 'fatal');
  process.exit(1);
});
