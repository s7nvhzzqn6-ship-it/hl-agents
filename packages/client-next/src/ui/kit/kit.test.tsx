import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { AppShell, PageHeader, PageLayout } from "../layout/index.ts";
import { Button, Badge, Avatar, EmptyState } from "./index.ts";
import { Modal } from "../overlays/index.ts";

describe("design system kit", () => {
  it("renders Button variants, loading state and click", () => {
    const onClick = vi.fn();
    render(
      <Button variant="primary" loading={false} onClick={onClick}>
        发送
      </Button>,
    );
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    const { rerender } = render(<Button loading>保存</Button>);
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    rerender(<Button loading={false}>保存</Button>);
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  it("renders Badge, Avatar and EmptyState", () => {
    render(
      <div>
        <Badge tone="brand">共享</Badge>
        <Avatar name="测试 Bot" seed="bot-1" />
        <EmptyState title="空状态" description="暂无内容" />
      </div>,
    );
    expect(screen.getByText("共享")).toBeInTheDocument();
    expect(screen.getByLabelText("测试 Bot")).toBeInTheDocument();
    expect(screen.getByText("暂无内容")).toBeInTheDocument();
  });
});

describe("AppShell + PageHeader", () => {
  function Harness({ onClose }: { onClose: () => void }) {
    const [collapsed, setCollapsed] = useState(false);
    return (
      <AppShell
        value={{
          sidebarCollapsed: collapsed,
          mobileSidebarOpen: false,
          toggleSidebar: () => setCollapsed((value) => !value),
          openMobileSidebar: () => undefined,
          closeMobileSidebar: () => undefined,
          closePage: onClose,
        }}
        sidebar={<div data-testid="sidebar-content">侧栏</div>}
      >
        <PageLayout header={<PageHeader title="群聊" subtitle="测试" showClose onClose={onClose} />}>
          <div>页面内容</div>
        </PageLayout>
      </AppShell>
    );
  }

  it("automatically provides sidebar toggle and close X on every page header", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    expect(screen.getByTestId("sidebar-content")).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /侧栏/ });
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "展开侧栏" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(screen.getByRole("button", { name: "收起侧栏" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭页面" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Modal", () => {
  it("opens and closes with accessible dialog semantics", () => {
    const { rerender } = render(
      <Modal open onOpenChange={() => undefined} title="邀请好友">
        <div>弹窗内容</div>
      </Modal>,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("弹窗内容")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关闭" })).toBeInTheDocument();
    rerender(
      <Modal open={false} onOpenChange={() => undefined} title="邀请好友">
        <div>弹窗内容</div>
      </Modal>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
