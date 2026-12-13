/** Must be the very first import of the test harness: runs before config/dotenv load, so tests never hit the network. */
process.env.CLAWD_QUIET_CONSOLE = '1';
process.env.LOG_LEVEL = 'error';
process.env.CREATEAI_API_KEY = '';
process.env.CREATEAI_ACCESS_TOKEN = '';
process.env.CREATEAI_API_MODE = 'auto';
process.env.RERANK_ENABLED = 'false';
process.env.MCP_CONFIG = './does-not-exist.json';
process.env.SKILLS_DIR = './skills';
export {};
