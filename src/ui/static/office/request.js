import { newId } from '../shared/ids.js';

/**
 * A button that saves something: pressed twice, it saves once.
 *
 * Every request has an ID, and the database does the same request only once. When the
 * answer gets lost, the next press sends the same request again, with the details as they
 * were, and so finds out. While `unsure` is true the page keeps the form as it is.
 *
 * @template Details, Result
 * @param {(id: string, details: Details) => Promise<Result>} save
 */
export function createRequest(save) {
  let open = null;
  let running = null;
  return {
    /** The last answer got lost: it may have been saved, or not. */
    get unsure() {
      return open !== null && running === null;
    },
    /** @param {Details} details */
    run(details) {
      if (running) return running;
      open ??= { id: newId(), details };
      const { id, details: asSent } = open;
      running = (async () => {
        try {
          const result = await save(id, asSent);
          open = null;
          return result;
        } catch (error) {
          if (!error?.unsure) open = null;
          throw error;
        } finally {
          running = null;
        }
      })();
      return running;
    },
  };
}
