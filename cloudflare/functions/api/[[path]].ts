// Every /api/* request goes to the LeadLens API router (src/app.ts).
import { handleApi } from "../../src/app";

export const onRequest: PagesFunction<Env> = ({ request, env }) => handleApi(request, env);
