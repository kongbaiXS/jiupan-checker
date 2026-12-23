import test from 'node:test';
import { rounds } from './random.mjs';

test('38 随机真删，第 51 到 100 轮', () => rounds(50, 100));
