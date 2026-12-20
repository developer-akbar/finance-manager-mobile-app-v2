import { defaultMfNavService } from '../_lib/mfNavService.js';

export default async function handler(req, res) {
  return defaultMfNavService.handleNodeRequest(req, res);
}
