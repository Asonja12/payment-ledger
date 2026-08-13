import { SetMetadata } from '@nestjs/common';

export const RAW_RESPONSE_KEY = 'rawResponse';

/**
 * Opts a handler out of the `{ success, data }` envelope.
 *
 * Exists for the provider webhook receivers, which have to answer in the shape
 * the provider expects rather than ours. It is a decorator rather than a URL
 * check in the interceptor because the URL check was subtly wrong: matching any
 * path *containing* `/webhooks/` also swallowed the envelope on
 * `/v1/admin/webhooks/:id/replay`, an ordinary API endpoint that merely has the
 * word in its path. Metadata on the handler cannot mis-fire that way.
 */
export const RawResponse = () => SetMetadata(RAW_RESPONSE_KEY, true);
