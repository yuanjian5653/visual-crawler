"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const utils_1 = require("../utils");
const BaseConfig_1 = __importDefault(require("./BaseConfig"));
const scrollInterval_1 = require("./scrollInterval");
class LoopConfig extends BaseConfig_1.default {
    url;
    quitLoopWhenExecutedTimesEqual;
    executedTimesLimitation = 0;
    fixedItem;
    variableList;
    scrollDown;
    scrollTime;
    scrollInterval;
    scrollIntervalUnit;
    scrollType;
    scrollScope;
    scrollXPath;
    IfStopScroll;
    checkedJumpLoopClick;
    disabledScrollAutoRemoveDuplication;
    constructor(config) {
        super(config);
        this.url = (0, utils_1.repairURL)(config.URL);
        this.loopType = config.LoopType;
        this.quitLoopWhenExecutedTimesEqual = config.QuitLoopWhenExecutedTimesEqual == 'true';
        this.executedTimesLimitation = parseInt(config.ExecutedTimesLimitation);
        if (this.loopType == "FixedItem") {
            this.fixedItem = this.getElementXPath(config.FixedItem);
        }
        this.waitItem = config.WaitItem;
        this.variableList = this.getElementXPath(config.VariableList);
        this.scrollDown = config.ScrollDown;
        this.scrollTime = parseInt(config.ScrollTime);
        this.scrollInterval = (0, scrollInterval_1.parseScrollInterval)(config.ScrollInterval, config.ScrollIntervalUnit);
        this.scrollIntervalUnit = config.ScrollIntervalUnit;
        this.scrollType = parseInt(config.ScrollType);
        this.scrollScope = config.ScrollScope === '1' ? 1 : 0;
        if (this.scrollScope === 1) {
            this.scrollXPath = this.getElementXPath(config.ScrollXPath);
        }
        this.IfStopScroll = config.IfStopScroll === 'true';
        this.checkedJumpLoopClick = config.CheckedJumpLoopClick !== 'false';
        this.disabledScrollAutoRemoveDuplication = config.DisabledScrollAutoRemoveDuplication === 'true';
    }
}
exports.default = LoopConfig;
