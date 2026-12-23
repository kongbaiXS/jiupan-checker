import test from 'node:test';
import { unplugEverywhere } from './unplug.mjs';

test('22 任何一步断开参照盘都没有结论', () => unplugEverywhere('F'));
