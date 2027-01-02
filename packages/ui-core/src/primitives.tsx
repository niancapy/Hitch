import * as Modal from "@radix-ui/react-dialog";
import * as Toggle from "@radix-ui/react-switch";
import * as Tab from "@radix-ui/react-tabs";
import { IconClose } from "./icons";
import type { ComponentProps, ReactNode } from "react";

export function Button({ className = "", type = "button", ...props }: ComponentProps<"button">) {
  return <button type={type} className={"btn " + className} {...props} />;
}

export function Badge({ children }: { children: ReactNode }) {
  return <span className="badge">{children}</span>;
}

export function Card({ children }: { children: ReactNode }) {
  return <section className="card">{children}</section>;
}

export function Input(props: ComponentProps<"input">) { return <input {...props} />; }
export function Textarea(props: ComponentProps<"textarea">) { return <textarea {...props} />; }

export function Switch(props: ComponentProps<typeof Toggle.Root>) {
  return <Toggle.Root className="switch" {...props}><Toggle.Thumb /></Toggle.Root>;
}

export const Tabs = Tab;

type DialogProps = {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  side?: "left" | "right";
  returnFocus?: HTMLElement;
};

export function Dialog({ title, open, onOpenChange, children, side, returnFocus }: DialogProps) {
  return <Modal.Root open={open} onOpenChange={onOpenChange}>
    <Modal.Portal>
      <Modal.Overlay className="veil" />
      <Modal.Content className={side ? "sheet " + side : "modal"} aria-describedby={undefined}
        onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
        onCloseAutoFocus={event => {
          if (returnFocus?.isConnected) {
            event.preventDefault();
            returnFocus.focus();
          }
        }}>
        <div className="row">
          <Modal.Title className="grow">{title}</Modal.Title>
          <Modal.Close asChild><Button aria-label="关闭"><IconClose size={15} /></Button></Modal.Close>
        </div>
        {children}
      </Modal.Content>
    </Modal.Portal>
  </Modal.Root>;
}

export function Sheet(props: DialogProps & { side: "left" | "right" }) {
  return <Dialog {...props} />;
}
