import './env';

/**
 * A ceiling small enough for one test to cross.
 *
 * The uploads route declares its throttle as static metadata, so the number is read when the controller
 * module is first loaded. This file exists to be imported before `app.helper` pulls the app in; the
 * functional upload suite runs with the generous default from `env.ts` so its cases never compete.
 */
process.env.UPLOADS_PER_MINUTE = '3';
