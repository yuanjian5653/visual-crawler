"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const customizeCookie_1 = require("../models/customizeCookie");
const httpHeader_1 = require("../models/httpHeader");
const retryCondition_1 = require("../models/retryCondition");
const BaseConfig_1 = __importDefault(require("./BaseConfig"));
const xml2js_1 = __importDefault(require("xml2js"));
const utils_1 = require("../utils");
const scrollInterval_1 = require("./scrollInterval");
const parser = new xml2js_1.default.Parser({ explicitArray: false, ignoreAttrs: true });
class NavigateConfig extends BaseConfig_1.default {
    url;
    timeOut = 120;
    scrollDown;
    scrollTime;
    scrollInterval;
    scrollIntervalUnit;
    scrollType;
    scrollXPath;
    scrollScope;
    IfStopScroll;
    useCustomizeCookie;
    customizeCookies;
    retryConditions;
    maxRetry;
    enableRetry;
    retryInterval;
    enableSwitchIp;
    enableSwitchUserAgent;
    clearCache;
    autoRetry;
    textContain;
    urlContain;
    textNotContain;
    iPType;
    requestBodyContent = '';
    requestMethod = 'GET';
    requestHeaders = [];
    navigateType = "None";
    userAgents = [];
    constructor(config, extensionElements) {
        super(config);
        this.url = (0, utils_1.repairURL)(config.URL);
        this.timeOut = parseInt(config.TimeOut);
        this.scrollDown = config.ScrollDown == 'true';
        this.scrollTime = parseInt(config.ScrollTime);
        this.IfStopScroll = config.IfStopScroll === 'true';
        this.scrollInterval = (0, scrollInterval_1.parseScrollInterval)(config.ScrollInterval, config.ScrollIntervalUnit);
        this.scrollIntervalUnit = config.ScrollIntervalUnit;
        this.scrollType = parseInt(config.ScrollType);
        this.scrollScope = config.ScrollScope === '1' ? 1 : 0;
        if (this.scrollScope === 1) {
            this.scrollXPath = this.getElementXPath(config.ScrollXPath);
        }
        this.useCustomizeCookie = config.UseCustomizeCookie == 'true';
        if (this.useCustomizeCookie && config.CustomizeCookie) {
            this.customizeCookies = [];
            parser.parseString(config.CustomizeCookie, (err, result) => {
                if (err)
                    return;
                const parseCookie = (cookie) => {
                    const customizeCookie = new customizeCookie_1.CustomizeCookie();
                    customizeCookie.creationTime = parseInt(cookie.CreationTime);
                    customizeCookie.expiry = parseInt(cookie.Expiry);
                    customizeCookie.host = cookie.Host;
                    customizeCookie.isDomain = cookie.IsDomain == 'true';
                    customizeCookie.isHttpOnly = cookie.IsHttpOnly == 'true';
                    customizeCookie.isSecure = cookie.IsSecure == 'true';
                    customizeCookie.isSession = cookie.IsSession == 'true';
                    customizeCookie.lastAccessed = cookie.LastAccessed;
                    customizeCookie.name = cookie.Name;
                    customizeCookie.path = cookie.Path;
                    customizeCookie.rawHost = cookie.RawHost;
                    customizeCookie.value = cookie.Value;
                    return customizeCookie;
                };
                const cookies = result.ArrayOfCustomizeCookie.CustomizeCookie;
                if (Array.isArray(cookies)) {
                    for (const cookie of cookies) {
                        const customizeCookie = parseCookie(cookie);
                        this.customizeCookies.push(customizeCookie);
                    }
                }
                else {
                    const customizeCookie = parseCookie(cookies);
                    this.customizeCookies.push(customizeCookie);
                }
            });
        }
        this.maxRetry = parseInt(config.MaxRetry);
        this.enableRetry = config.EnableRetry == 'true';
        this.retryInterval = parseInt(config.RetryInterval);
        this.enableSwitchIp = config.EnableSwitchIp == 'true';
        this.enableSwitchUserAgent = config.EnableSwitchUserAgent == 'true';
        this.clearCache = config.ClearCache == 'true';
        this.iPType = parseInt(config.IPType);
        if (this.enableRetry) {
            this.retryConditions = new Array();
            this.getEntityFromExtensionElements("xml:NavigateAction.RetryConditions", extensionElements, (result) => {
                if (!result.MainValue?.trim())
                    return;
                let rc = new retryCondition_1.RetryCondition();
                rc.conditionType = result.ConditionType;
                rc.containsOrNot = result.ContainsOrNot == 'true';
                rc.mainValue = result.MainValue;
                rc.minorValue = result.MinorValue;
                this.retryConditions[this.retryConditions.length] = rc;
            });
            this.getEntityFromExtensionElements("xml:NavigateAction.UserAgents", extensionElements, (result) => {
                this.userAgents[this.userAgents.length] = result.userAgent;
            });
        }
        this.textContain = config.TextContain;
        this.urlContain = config.UrlContain;
        this.textNotContain = config.TextNotContain;
        this.autoRetry = config.AutoRetry == 'true';
        this.navigateType = config.NavigateType;
        if (!this.navigateType) {
            this.navigateType = "OpenWebpage";
        }
        this.requestBodyContent = config.RequestBodyContent;
        this.requestMethod = config.RequestMethod;
        this.requestHeaders = [];
        this.getEntityFromExtensionElements("xml:NavigateAction.RequestHeaders", extensionElements, (result) => {
            let header = new httpHeader_1.HttpHeader();
            header.name = result.Name;
            header.value = result.Value;
            this.requestHeaders.push(header);
        });
    }
}
exports.default = NavigateConfig;
