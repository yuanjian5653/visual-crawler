"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const extractItem_1 = require("../models/extractItem");
const operation_1 = require("../models/operation");
const trigger_1 = require("../models/trigger");
const BaseConfig_1 = __importDefault(require("./BaseConfig"));
class ExtractDataConfig extends BaseConfig_1.default {
    url;
    extractTriggerStatus = 0;
    filePath;
    extractTemplate;
    triggers;
    uniqueGroup;
    constructor(config, extensionElements) {
        super(config);
        this.url = config.URL;
        this.extractTriggerStatus = parseInt(config.ExtractTriggerStatus);
        this.filePath = config.FilePath;
        this.extractTemplate = new Array();
        this.triggers = new Array();
        this.uniqueGroup = new Array();
        for (let key in extensionElements.values) {
            let items = extensionElements.values[key];
            if (items.$type == "xml:ExtractDataAction.ExtractTemplate" && items.$children) {
                for (let c of items.$children) {
                    let extractItem = new extractItem_1.ExtractItem();
                    extractItem.absXpath = c.AbsXpath;
                    extractItem.id = parseInt(c.Id);
                    extractItem.parentId = parseInt(c.ParentId);
                    extractItem.alertWhenNotFound = c.AlertWhenNotFound == 'true';
                    extractItem.allowDefaultValue = c.AllowDefaultValue == 'true';
                    extractItem.allowNull = c.AllowNull == 'true';
                    extractItem.allowSkip = c.AllowSkip == 'true';
                    extractItem.backUpAbsXPath = c.BackUpAbsXPath;
                    extractItem.backUpRelativeXPath = c.BackUpRelativeXPath;
                    extractItem.useBackupIframePath = c.UseBackupIframePath == 'true';
                    extractItem.backUpIframeXPath = c.BackUpIframeXPath;
                    extractItem.useBackupPath = c.UseBackupPath == 'true';
                    extractItem.useBackupRelativePath = c.UseBackupRelativePath == 'true';
                    extractItem.header = c.Header;
                    extractItem.name = c.Name;
                    extractItem.relativeXpath = c.RelativeXpath;
                    extractItem.useRelativeXPath = c.UseRelativeXPath == 'true';
                    extractItem.operations = [];
                    extractItem.ExtractType = c.ExtractType;
                    extractItem.type = c.type;
                    extractItem.CustomizeField = c.CustomizeField;
                    if (c.$children) {
                        for (let obj of c.$children) {
                            if (obj.$type == "xml:Operation") {
                                let op = new operation_1.Operation();
                                op.formatType = obj.FormatType;
                                op.index = obj.Index;
                                op.input = obj.Input;
                                op.name = obj.Name;
                                op.output = obj.Output;
                                op.parameters = [];
                                if (obj.$children) {
                                    for (let p of obj.$children) {
                                        if (p.$type == "xml:Parameter") {
                                            op.parameters.push(p.Value);
                                        }
                                    }
                                }
                                extractItem.operations.push(op);
                            }
                        }
                    }
                    extractItem.IsAppend = c.IsAppend == 'true';
                    extractItem.MatchAll = c.MatchAll == 'true';
                    extractItem.FixedValue = c.FixedValue ? c.FixedValue : '';
                    extractItem.NullValue = c.NullValue ? c.NullValue : '';
                    extractItem.isIFrame = c.IsIFrame == 'true';
                    if (extractItem.isIFrame) {
                        extractItem.iFrameXpath = c.IFrameAbsXPath;
                    }
                    extractItem.IsUniqueGroup = c.IsUniqueGroup == 'true';
                    if (extractItem.IsUniqueGroup) {
                        this.uniqueGroup.push(extractItem.name);
                    }
                    this.extractTemplate[this.extractTemplate.length] = extractItem;
                }
            }
            else if (items.$type == "xml:ExtractDataAction.Triggers" && items.$children) {
                for (let c of items.$children) {
                    for (let triggerItem of c.$children) {
                        let trigger = new trigger_1.Trigger();
                        trigger.Status = Number(triggerItem.Status);
                        trigger.Priority = Number(triggerItem.Priority);
                        trigger.Name = triggerItem.Name;
                        trigger.LoopLevel = Number(triggerItem.LoopLevel);
                        trigger.Enabled = triggerItem.Enabled == 'true' || triggerItem.Enabled == 'True';
                        for (let triggerGroupItem of triggerItem.$children) {
                            let triggerGroup = new trigger_1.TriggerAdditionGroup();
                            let triggerAdditions = [];
                            triggerGroup.Id = triggerGroup.Id;
                            for (let triggerAdditionItem of triggerGroupItem.$children) {
                                let triggerAddition = new trigger_1.TriggerAddition();
                                triggerAddition.Content = triggerAdditionItem.Content;
                                triggerAddition.DateTimeType = triggerAdditionItem.DateTimeType;
                                triggerAddition.Day = Number(triggerAdditionItem.Day);
                                triggerAddition.FieldName = triggerAdditionItem.FieldName;
                                triggerAddition.FormatDateTimeType = triggerAdditionItem.FormatDateTimeType;
                                triggerAddition.FormatTemplate = triggerAdditionItem.FormatTemplate;
                                triggerAddition.Hour = Number(triggerAdditionItem.Hour);
                                triggerAddition.Id = Number(triggerAdditionItem.Id);
                                triggerAddition.Increase = triggerAdditionItem.Increase == 'true' || triggerAdditionItem.Increase == 'True';
                                triggerAddition.Minute = Number(triggerAdditionItem.Minute);
                                triggerAddition.Month = Number(triggerAdditionItem.Month);
                                triggerAddition.OperatingSymbol = triggerAdditionItem.OperatingSymbol;
                                triggerAddition.Second = Number(triggerAdditionItem.Second);
                                triggerAddition.Year = Number(triggerAdditionItem.Year);
                                if (triggerAdditionItem.$children != undefined) {
                                    for (let obj of triggerAdditionItem.$children) {
                                        if (obj.$type == "xml:Operation") {
                                            let op = new operation_1.Operation();
                                            op.formatType = obj.FormatType;
                                            op.index = Number(obj.Index);
                                            op.input = obj.Input;
                                            op.name = obj.Name;
                                            op.output = obj.Output;
                                            op.parameters = [];
                                            for (let p of obj.$children) {
                                                if (p.$type == "xml:Parameter") {
                                                    op.parameters.push(p.Value);
                                                }
                                            }
                                            triggerAddition.Operations.push(op);
                                        }
                                    }
                                }
                                triggerAdditions.push(triggerAddition);
                            }
                            triggerGroup.TriggerAdditions = triggerAdditions;
                            trigger.TriggerAdditionGroups.push(triggerGroup);
                        }
                        this.triggers.push(trigger);
                    }
                }
            }
        }
    }
}
exports.default = ExtractDataConfig;
