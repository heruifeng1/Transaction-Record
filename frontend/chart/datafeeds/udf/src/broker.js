
import Datafeed from './datafeed.js'

broker_factory: function (host) {
  console.log(host)

  return new Brokers.BrokerSample(host, datafeed)
},
broker_config: {
  configFlags: {
    supportNativeReversePosition: true,
      supportClosePosition: true,
        supportPLUpdate: true,
          supportLevel2Data: false,
            showQuantityInsteadOfAmount: true,
              supportEditAmount: false,
                supportOrderBrackets: true,
                  supportMarketBrackets: true,
                    supportPositionBrackets: true,
    },
  durations: [
    { name: 'DAY', value: 'DAY' },
    { name: 'GTC', value: 'GTC' },
  ],
  }