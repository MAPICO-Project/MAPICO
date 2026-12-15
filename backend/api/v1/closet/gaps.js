import { createRoute } from '../../../lib/route.js';
import { closetGaps } from '../../../lib/recommendations.js';

export const createHandler = createRoute({ methods: ['GET'], run: closetGaps });
export default createHandler();
