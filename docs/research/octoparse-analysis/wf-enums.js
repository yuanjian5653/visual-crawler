"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ElementNotFoundHandleType = exports.CaptchaFailureElementType = exports.ActionClass = exports.LogKey = exports.LogType = exports.TaskType = void 0;
const BackPreWebPageAction_1 = __importDefault(require("../actions/BackPreWebPageAction"));
const BranchAction_1 = __importDefault(require("../actions/BranchAction"));
const ClickAction_1 = __importDefault(require("../actions/ClickAction"));
const ConditionAction_1 = __importDefault(require("../actions/ConditionAction"));
const EmptyAction_1 = __importDefault(require("../actions/EmptyAction"));
const EnterCaptchaAction_1 = __importDefault(require("../actions/EnterCaptchaAction"));
const EnterTextAction_1 = __importDefault(require("../actions/EnterTextAction"));
const ExtractDataAction_1 = __importDefault(require("../actions/ExtractDataAction"));
const LoopAction_1 = __importDefault(require("../actions/LoopAction"));
const LoopStartAction_1 = __importDefault(require("../actions/LoopStartAction"));
const MouseOverAction_1 = __importDefault(require("../actions/MouseOverAction"));
const NavigateAction_1 = __importDefault(require("../actions/NavigateAction"));
const SwitchComboAction_1 = __importDefault(require("../actions/SwitchComboAction"));
var TaskType;
(function (TaskType) {
    TaskType[TaskType["Customize"] = 1] = "Customize";
    TaskType[TaskType["Template"] = 10] = "Template";
})(TaskType || (exports.TaskType = TaskType = {}));
var LogType;
(function (LogType) {
    LogType[LogType["Info"] = 0] = "Info";
    LogType[LogType["Error"] = 1] = "Error";
    LogType[LogType["Resource"] = 2] = "Resource";
    LogType[LogType["DebugLogger"] = 3] = "DebugLogger";
})(LogType || (exports.LogType = LogType = {}));
exports.LogKey = {
    Common: {
        BeforeWaitTime: 'Common.BeforeWaitTime',
        BeforeWaitXPath: 'Common.BeforeWaitXPath',
        Retry: {
            URL: {
                Found: 'Common.Retry.URL.Found',
                NotFound: 'Common.Retry.URL.NotFound',
            },
            Text: {
                Found: 'Common.Retry.Text.Found',
                NotFound: 'Common.Retry.Text.NotFound',
            },
            XPath: {
                Found: 'Common.Retry.XPath.Found',
                NotFound: 'Common.Retry.XPath.NotFound',
            },
            Success: 'Common.Retry.Success',
            Failure: 'Common.Retry.Failure',
        },
        SwitchIP: 'Common.SwitchIP',
        ResourceSWitchIp: 'Common.ResourceSWitchIp',
        SwitchUA: 'Common.SwitchUA',
        Scroll: {
            Global: {
                Screen: 'Common.Scroll.Global.Screen',
                Bottom: 'Common.Scroll.Global.Bottom',
            },
            Local: {
                Screen: 'Common.Scroll.Local.Screen',
                Bottom: 'Common.Scroll.Local.Bottom',
            },
            Finish: 'Common.Scroll.Finish',
        },
        Ajax: {
            Action: 'Common.Ajax.Action',
            Success: 'Common.Ajax.Success',
            Failure: 'Common.Ajax.Failure',
        },
    },
    Navigate: {
        Begin: 'Navigate.Begin',
        BeginWithLoop: 'Navigate.BeginWithLoop',
        ClearCache: {
            Success: 'Navigate.ClearCache.Success',
            Failure: 'Navigate.ClearCache.Failure',
        },
        Cookies: {
            Success: 'Navigate.Cookies.Success',
            Failure: 'Navigate.Cookies.Failure',
        },
        Goto: {
            Loading: 'Navigate.Goto.Loading',
            Success: 'Navigate.Goto.Success',
            Failure: 'Navigate.Goto.Failure',
        },
        Error: {
            Timeout: 'Navigate.Error.Timeout',
            NotFondURL: 'Navigate.Error.NotFondURL',
        },
    },
    Click: {
        Begin: 'Click.Begin',
        NewWindow: {
            Action: 'Click.NewWindow.Action',
            Loading: 'Click.NewWindow.Loading',
            Success: 'Click.NewWindow.Success',
            Failure: 'Click.NewWindow.Failure',
        },
        Error: {
            Timeout: 'Click.Error.Timeout',
            NotFound: 'Click.Error.NotFound',
            HrefInvalid: 'Click.Error.HrefInvalid',
        },
    },
    ExtractData: {
        Begin: 'ExtractData.Begin',
        Success: 'ExtractData.Success',
        Trigger: {
            NotSave: 'ExtractData.Trigger.NotSave',
            BreakLoop: 'ExtractData.Trigger.BreakLoop',
            EndWorkflow: 'ExtractData.Trigger.EndWorkflow',
        },
        Error: {
            Empty: 'ExtractData.Error.Empty',
            Trigger: {
                NotFoundField: 'ExtractData.Error.Trigger.NotFoundField',
            },
        },
    },
    Loop: {
        Begin: {
            FixedItem: 'Loop.Begin.FixedItem',
            FixedList: 'Loop.Begin.FixedList',
            VarilableList: 'Loop.Begin.VarilableList',
            URLList: 'Loop.Begin.URLList',
            TextList: 'Loop.Begin.TextList',
            Scroll: 'Loop.Begin.Scroll',
        },
        Action: 'Loop.Action',
        Error: 'Loop.Error',
        Finish: 'Loop.Finish',
    },
    EnterText: {
        Begin: 'EnterText.Begin',
        Action: 'EnterText.Action',
        Enter: 'EnterText.Enter',
        Error: {
            NotString: 'EnterText.Error.NotString',
        },
    },
    MouseOver: {
        Begin: 'MouseOver.Begin',
    },
    EnterCapacha: {
        Begin: 'EnterCapacha.Begin',
        Action: 'EnterCapacha.Action',
        Complete: 'EnterCapacha.Complete',
        ResourceCpathca: 'EnterCapacha.ResourceCpathca',
        PhotoCpathca: 'EnterCapacha.PhotoCpathca',
        RecaptchaV2Cpathca: 'EnterCapacha.RecaptchaV2Cpathca',
        RecaptchaV3Cpathca: 'EnterCapacha.RecaptchaV3Cpathca',
        HcaptchaCpathca: 'EnterCapacha.HcaptchaCpathca',
        Error: {
            Retry: 'EnterCapacha.Error.Retry',
            Distance: 'EnterCapacha.Error.Distance',
            ClickArea: 'EnterCapacha.Error.ClickArea',
            InputNotFound: 'EnterCapacha.Error.InputNotFound',
            ImageNotFound: 'EnterCapacha.Error.ImageNotFound',
            TipImageNotFound: 'EnterCapacha.Error.TipImageNotFound',
            HuaKuaiImageNotFound: 'EnterCapacha.Error.HuaKuaiImageNotFound',
            Captcha: 'EnterCapacha.Error.Captcha',
        },
    },
    Cloudflare: {
        Detect: 'Cloudflare.Detect',
        Action: 'Cloudflare.Action',
        Result: {
            Success: 'Cloudflare.Result.Success',
            Failed: 'Cloudflare.Result.Failed',
            Skipped: 'Cloudflare.Result.Skipped',
        },
    },
    SwitchCombo: {
        Begin: 'SwitchCombo.Begin',
    },
    BackPreWebPage: {
        Begin: 'BackPreWebPage.Begin',
    },
    Condition: {
        Begin: 'Condition.Begin',
    },
    Branch: {
        Begin: 'Branch.Begin',
        Action: {
            Allow: 'Branch.Action.Allow',
            Text: {
                Normal: {
                    Success: 'Branch.Action.Text.Normal.Success',
                    Failure: 'Branch.Action.Text.Normal.Failure',
                },
                Loop: {
                    Success: 'Branch.Action.Text.Loop.Success',
                    Failure: 'Branch.Action.Text.Loop.Failure',
                },
            },
            Element: {
                Normal: {
                    Success: 'Branch.Action.Element.Normal.Success',
                    Failure: 'Branch.Action.Element.Normal.Failure',
                },
                Loop: {
                    Success: 'Branch.Action.Element.Loop.Success',
                    Failure: 'Branch.Action.Element.Loop.Failure',
                },
            },
        },
    },
    GlobalCookies: {
        Success: 'GlobalCookies.Success',
        Failure: 'GlobalCookies.Failure',
    },
};
exports.ActionClass = {
    ["EmptyAction"]: EmptyAction_1.default,
    ["NavigateAction"]: NavigateAction_1.default,
    ["ClickAction"]: ClickAction_1.default,
    ["ExtractDataAction"]: ExtractDataAction_1.default,
    ["LoopAction"]: LoopAction_1.default,
    ["LoopAction.Start"]: LoopStartAction_1.default,
    ["EnterTextAction"]: EnterTextAction_1.default,
    ["MouseOverAction"]: MouseOverAction_1.default,
    ["EnterCapachaAction"]: EnterCaptchaAction_1.default,
    ["SwitchCombo2Action"]: SwitchComboAction_1.default,
    ["ConditionAction"]: ConditionAction_1.default,
    ["BranchAction"]: BranchAction_1.default,
    ["BackPreWebPageAction"]: BackPreWebPageAction_1.default,
};
var CaptchaFailureElementType;
(function (CaptchaFailureElementType) {
    CaptchaFailureElementType["XPath"] = "XPath";
    CaptchaFailureElementType["Text"] = "Text";
})(CaptchaFailureElementType || (exports.CaptchaFailureElementType = CaptchaFailureElementType = {}));
var ElementNotFoundHandleType;
(function (ElementNotFoundHandleType) {
    ElementNotFoundHandleType[ElementNotFoundHandleType["NotHandle"] = 0] = "NotHandle";
    ElementNotFoundHandleType[ElementNotFoundHandleType["AllowEmpty"] = 1] = "AllowEmpty";
    ElementNotFoundHandleType[ElementNotFoundHandleType["AllowSkip"] = 2] = "AllowSkip";
    ElementNotFoundHandleType[ElementNotFoundHandleType["SetBackup"] = 3] = "SetBackup";
    ElementNotFoundHandleType[ElementNotFoundHandleType["ModifyXPath"] = 4] = "ModifyXPath";
})(ElementNotFoundHandleType || (exports.ElementNotFoundHandleType = ElementNotFoundHandleType = {}));
