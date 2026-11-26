// Get a CryptoCompare API key CryptoCompare https://www.cryptocompare.com/coins/guides/how-to-use-our-api/
export const apiKey = "dec03cea15f46fddb7ab13c73b59912b08984bfe763cb6cb7cfc84c977908704"
// Makes requests to CryptoCompare API 向CryptoCompare API发出请求
/**
 * 发起 CryptoCompare API 请求
 * @param {string} path - API 请求路径
 * @returns {Promise<Object>} 返回 JSON 格式的响应数据
 * @throws {Error} 当 API 请求失败时抛出错误
 */
export async function makeApiRequest (path) {
  try
  {
    const url = new URL(`https://min-api.cryptocompare.com/${path}`)
    url.searchParams.append('api_key', apiKey)
    const response = await fetch(url.toString())
    return response.json()
  } catch (error)
  {
    throw new Error(`CryptoCompare request error: ${error.status}`)
  }
}

// Generates a symbol ID from a pair of the coins 从一对硬币生成符号ID
/**
 * 生成交易对的简短和完整格式的符号
 * @param {string} exchange - 交易所名称
 * @param {string} fromSymbol - 交易对中的基础货币
 * @param {string} toSymbol - 交易对中的计价货币
 * @returns {Object} 包含简短格式(short)和完整格式(full)的对象
 * @example
 * generateSymbol('BINANCE', 'BTC', 'USDT')
 * // 返回: { short: 'BTC/USDT', full: 'BINANCE:BTC/USDT' }
 */
export function generateSymbol (exchange, fromSymbol, toSymbol) {
  const short = `${fromSymbol}/${toSymbol}`
  return {
    short,
    full: `${exchange}:${short}`,
  }
}

// Returns all parts of the symbol  返回符号的所有部分
/**
 * 解析完整交易对符号字符串为对象格式
 * @param {string} fullSymbol - 完整的交易对符号字符串,格式为 "exchange:fromSymbol/toSymbol"
 * @returns {Object|null} 返回包含 exchange、fromSymbol、toSymbol 的对象,解析失败时返回 null
 * @example
 * parseFullSymbol("BINANCE:BTC/USDT") 
 * // 返回 { exchange: "BINANCE", fromSymbol: "BTC", toSymbol: "USDT" }
 */
export function parseFullSymbol (fullSymbol) {
  const match = fullSymbol.match(/^(\w+):(\w+)\/(\w+)$/)
  if (!match)
  {
    return null
  }

  return {
    exchange: match[1],
    fromSymbol: match[2],
    toSymbol: match[3],
  }
}
