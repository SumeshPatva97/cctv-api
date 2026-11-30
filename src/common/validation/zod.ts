import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

// Adds `.openapi()` to every Zod schema. Always import `z` from this module (never from
// 'zod' directly) so the extension is installed before any schema is declared.
extendZodWithOpenApi(z);

export { z };
export type { ZodTypeAny } from 'zod';
