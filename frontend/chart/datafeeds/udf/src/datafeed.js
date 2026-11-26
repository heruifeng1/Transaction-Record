/**
 * UDF Datafeed Implementation for TradingView
 * Custom implementation for local data server
 */

// TradingView UDF Datafeed implementation
function UDFCompatibleDatafeed(datafeedURL, requester, updateFrequency, limitedServerResponse) {
    this._datafeedURL = datafeedURL;
    this._requester = requester;
    this._updateFrequency = updateFrequency;
    this._limitedServerResponse = limitedServerResponse;
    this._configuration = {
        supports_search: true,
        supports_group_request: false,
        supports_marks: false,
        supports_timescale_marks: false,
        supports_time: true,
        supported_resolutions: ["1", "5", "15", "30", "60", "1D", "1W", "1M"],
        supports_multi_symbol: false
    };
}

UDFCompatibleDatafeed.prototype.onReady = function(callback) {
    var self = this;
    this._sendRequest("config", {}, function(response) {
        if (response) {
            callback(response);
        } else {
            callback(self._configuration);
        }
    });
};

UDFCompatibleDatafeed.prototype.searchSymbols = function(userInput, exchange, symbolType, onResultReadyCallback) {
    this._sendRequest("search", {
        limit: 30,
        query: userInput.toUpperCase(),
        type: symbolType,
        exchange: exchange
    }, function(data) {
        if (data && data.s !== 'error') {
            onResultReadyCallback(data);
        } else {
            onResultReadyCallback([]);
        }
    });
};

UDFCompatibleDatafeed.prototype.resolveSymbol = function(symbolName, onSymbolResolvedCallback, onResolveErrorCallback) {
    this._sendRequest("symbols", {
        symbol: symbolName
    }, function(data) {
        if (data && data.s !== 'error') {
            onSymbolResolvedCallback(data);
        } else {
            onResolveErrorCallback("unknown_symbol");
        }
    });
};

UDFCompatibleDatafeed.prototype.getBars = function(symbolInfo, resolution, periodParams, onHistoryCallback, onErrorCallback) {
    this._sendRequest("history", {
        symbol: symbolInfo.ticker || symbolInfo.name,
        from: periodParams.from,
        to: periodParams.to,
        resolution: resolution,
        countback: periodParams.countBack
    }, function(response) {
        if (response && response.s !== 'error') {
            var bars = [];
            if (response.t && response.t.length > 0) {
                for (var i = 0; i < response.t.length; ++i) {
                    bars.push({
                        time: response.t[i] * 1000,
                        close: response.c[i],
                        open: response.o ? response.o[i] : response.c[i],
                        high: response.h ? response.h[i] : response.c[i],
                        low: response.l ? response.l[i] : response.c[i],
                        volume: response.v ? response.v[i] : undefined
                    });
                }
            }
            onHistoryCallback(bars, {noData: bars.length === 0});
        } else {
            onErrorCallback(response ? response.errmsg : "Unknown error");
        }
    });
};

UDFCompatibleDatafeed.prototype.subscribeBars = function(symbolInfo, resolution, onRealtimeCallback, listenerGUID) {
    // For this implementation, we'll use polling
    // In a real implementation, you would use WebSocket
};

UDFCompatibleDatafeed.prototype.unsubscribeBars = function(listenerGUID) {
    // Unsubscribe from real-time updates
};

UDFCompatibleDatafeed.prototype.getServerTime = function(callback) {
    this._sendRequest("time", {}, function(response) {
        if (response && typeof response === 'number') {
            callback(response);
        }
    });
};

UDFCompatibleDatafeed.prototype._sendRequest = function(urlPath, params, callback) {
    var request = new XMLHttpRequest();
    var url = this._datafeedURL + '/' + urlPath;
    
    // Add query parameters
    if (Object.keys(params).length > 0) {
        url += '?' + Object.keys(params).map(function(key) {
            return encodeURIComponent(key) + '=' + encodeURIComponent(params[key]);
        }).join('&');
    }
    
    request.open('GET', url, true);
    request.onreadystatechange = function() {
        if (request.readyState === 4) {
            if (request.status === 200) {
                try {
                    var response = JSON.parse(request.responseText);
                    callback(response);
                } catch (e) {
                    console.error('Failed to parse response:', e);
                    callback(null);
                }
            } else {
                console.error('Request failed with status:', request.status);
                callback(null);
            }
        }
    };
    
    request.send();
};

// Export for use in the browser
if (typeof module !== 'undefined' && module.exports) {
    module.exports = UDFCompatibleDatafeed;
} else {
    window.UDFCompatibleDatafeed = UDFCompatibleDatafeed;
}