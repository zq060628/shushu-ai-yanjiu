"use strict";
// Local drafts only. Never infer equipment availability, skills, licences or budgets.
const IntakeSuggestions = {
  propose(question) {
    const text = String(question || "").trim();
    if (text.length < 5) return {};
    const result = {};
    if (/\bSNN\b|脉冲神经网络/i.test(text)) {
      result.domain = /梯度|gradient/i.test(text)
        ? "脉冲神经网络（SNN）的训练稳定性；重点核对梯度消失、梯度爆炸及代理梯度方法"
        : "脉冲神经网络（SNN）；对照任务、神经元模型与训练方法整理已有工作";
    } else if (/\bRAG\b|检索增强/i.test(text)) {
      result.domain = "检索增强生成（RAG）；分别核对检索阶段与生成阶段的质量、延迟和资源约束";
    } else if (/大语言模型|大模型|\bLLM\b/i.test(text)) {
      result.domain = "大语言模型；明确任务、模型规模与评测条件，核对最相近的已有方法";
    } else {
      result.domain = text.replace(/[。？！?!]+$/, "").slice(0, 180);
    }
    const datasets = [
      ...new Set(
        text.match(
          /\b(?:MNIST|Fashion-MNIST|CIFAR-?10(?:0)?|ImageNet|MS MARCO|SQuAD|HotpotQA|Natural Questions)\b/gi,
        ) || [],
      ),
    ];
    if (datasets.length)
      result.data = `计划核对 ${datasets.join("、")} 的版本、划分与任务适配性；访问许可待确认`;
    // Numeric suggestions require an explicit named quantity, not an index budget.
    const ram = text.match(/(?:可用内存|主机内存|系统内存|内存为|内存[:：])\s*(\d+(?:\.\d+)?)\s*GiB\b/i);
    const gpu = text.match(/(?:可用显存|显存为|显存[:：])\s*(\d+(?:\.\d+)?)\s*GiB\b/i);
    if (ram) result.ram_gib = ram[1];
    if (gpu) result.gpu_memory_gib = gpu[1];
    if (/仅(?:有|用|使用)?\s*CPU|无\s*GPU|没有\s*GPU/i.test(text)) {
      result.equipment = "仅使用 CPU；具体型号、核心数及可用内存待确认";
      result.gpu_memory_gib = "0";
    }
    return result;
  },
  remaining(value, suggestion) {
    if (typeof suggestion !== "string" || !suggestion || !suggestion.startsWith(value)) return "";
    return suggestion.slice(value.length);
  },
  accepts(event, input, suggestion) {
    return (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.isComposing &&
      !input.disabled &&
      !input.readOnly &&
      (input.selectionStart == null ||
        (input.selectionStart === input.value.length && input.selectionEnd === input.value.length)) &&
      !!this.remaining(input.value, suggestion)
    );
  },
};
if (typeof module !== "undefined") module.exports = IntakeSuggestions;
