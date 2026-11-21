import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

// Single place where Zod is extended with `.openapi()`; every schema imports `z` from here.
extendZodWithOpenApi(z);

export { z };
