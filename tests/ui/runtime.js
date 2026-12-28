// Stand-ins for what the Steam client and Decky Loader provide at runtime:
// window.SP_REACT / SP_JSX / SP_REACTDOM (Steam's React), window.DFL (@decky/ui)
// and the loader API that @decky/api connects to.
import * as React from "react";
import * as JSX from "react/jsx-runtime";
import * as ReactDOM from "react-dom";
import { createRoot } from "react-dom/client";

const h = React.createElement;
const omit = (props, ...keys) => {
  const out = { ...props };
  for (const k of keys) delete out[k];
  return out;
};

const modalRoots = [];
const DFL = {
  showModal: (modal) => {
    const el = document.createElement("div");
    el.className = "modal";
    document.body.appendChild(el);
    const root = createRoot(el);
    const Close = () => {
      root.unmount();
      el.remove();
    };
    root.render(React.cloneElement(modal, { closeModal: Close }));
    modalRoots.push(Close);
    return { Close, ClosedPromise: Promise.resolve() };
  },
  ModalRoot: ({ children }) => h("div", { role: "dialog" }, children),
  ConfirmModal: ({ strTitle, strDescription, strOKButtonText = "OK", strCancelButtonText = "Cancel", onOK, onCancel, closeModal }) =>
    h("div", { role: "dialog" }, h("h3", null, strTitle), h("p", null, strDescription),
      h("button", { onClick: () => { onOK?.(); closeModal?.(); } }, strOKButtonText),
      h("button", { onClick: () => { onCancel?.(); closeModal?.(); } }, strCancelButtonText)),
  ToggleField: ({ label, description, checked, disabled, onChange }) =>
    h("label", null,
      h("input", { type: "checkbox", "aria-label": label, checked: !!checked, disabled,
        onChange: (e) => onChange?.(e.target.checked) }),
      label, description ? h("small", null, description) : null),
  Navigation: { CloseSideMenus() {}, NavigateToExternalWeb: (url) => { window.__opened = url; } },
  staticClasses: { Title: "title" },
  PanelSection: ({ title, children }) =>
    h("section", { "data-panel": title ?? "" }, title ? h("h2", null, title) : null, children),
  PanelSectionRow: ({ children }) => h("div", { className: "row" }, children),
  ButtonItem: ({ onClick, disabled, children, description }) =>
    h("div", null, h("button", { onClick, disabled }, children), description ? h("small", null, description) : null),
  DialogButton: ({ onClick, disabled, children, style, ...rest }) =>
    h("button", { onClick, disabled, style, "aria-label": rest["aria-label"] }, children),
  Focusable: (props) => h("div", omit(props, "flow-children", "onActivate", "onCancel"), props.children),
  // Steam's QAM row. Rows built on it behave like buttons for tests.
  Field: ({ label, children, description, onActivate, onClick, onGamepadFocus, focusable }) =>
    h("div", focusable ? { role: "button", tabIndex: 0, onClick: onClick ?? onActivate, onFocus: onGamepadFocus, className: "field" } : { className: "field" },
      label, children, description ? h("small", null, description) : null),
  Spinner: () => h("span", { className: "spinner" }, "…"),
  TextField: ({ label, value, onChange, onKeyDown, bIsPassword, description }) =>
    h(
      "label",
      null,
      label,
      h("input", { "aria-label": label, value, onChange, onKeyDown, type: bIsPassword ? "password" : "text" }),
      description ? h("small", null, description) : null,
    ),
  SliderField: ({ label, value, min, max, step, onChange }) =>
    h("label", null, h("span", { className: "slider-label" }, label),
      h("input", { type: "range", "aria-label": String(label), value, min, max, step,
        onChange: (e) => onChange?.(Number(e.target.value)) })),
  DropdownItem: ({ label, rgOptions, selectedOption, onChange }) =>
    h("label", null, label,
      h("select", { "aria-label": label, value: selectedOption,
        onChange: (e) => onChange?.(rgOptions.find((o) => String(o.data) === e.target.value)) },
        rgOptions.map((o) => h("option", { key: o.data, value: o.data }, o.label)))),
};

window.SP_REACT = React;
window.SP_JSX = JSX;
window.SP_REACTDOM = ReactDOM;
window.DFL = DFL;
window.__toasts = [];
const listeners = new Map();
window.__emit = (event, args) => (listeners.get(event) ?? []).forEach((l) => l(...args));

window.__DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit = {
  connect(version, name) {
    const call = async (method, ...args) => {
      const r = await window.__pyCall(method, args);
      if (!r.success) throw new Error(r.res);
      return r.res;
    };
    const proxy = (url) => `http://127.0.0.1:1337/fetch?auth=test&fetch_url=${encodeURIComponent(url)}`;
    return {
      _version: version,
      _name: name,
      call,
      callable: (method) => (...args) => call(method, ...args),
      addEventListener: (e, l) => {
        listeners.set(e, [...(listeners.get(e) ?? []), l]);
        return l;
      },
      removeEventListener: (e, l) => listeners.set(e, (listeners.get(e) ?? []).filter((x) => x !== l)),
      toaster: { toast: (t) => window.__toasts.push(t) },
      executeInTab: (title, _async, code) => window.__execInTab(title, code),
      getExternalResourceURL: proxy,
      fetchNoCors: (url, init) => fetch(proxy(url), { ...init, credentials: "include" }),
      useQuickAccessVisible: () => true,
    };
  },
};

window.__mount = async (src) => {
  const mod = await import(src);
  const plugin = mod.default();
  window.__plugin = plugin;
  const root = createRoot(document.getElementById("root"));
  root.render(h("div", null, plugin.titleView, plugin.content));
};
