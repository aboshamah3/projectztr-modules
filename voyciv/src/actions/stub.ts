// Shared placeholder schemas for the scaffolded actions. Each action file replaces the
// input/output of its own actions; ids and effects must keep matching tool.json.
import { z } from 'zod';

export const AnyInput = z.object({}).loose();
export const AnyOutput = z.unknown();
