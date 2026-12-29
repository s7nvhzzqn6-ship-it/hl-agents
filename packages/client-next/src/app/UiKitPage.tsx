import { useState } from "react";
import { PageHeader, PageLayout } from "../ui/layout/index.ts";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  Select,
  Spinner,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Tooltip,
} from "../ui/kit/index.ts";
import { CommandMenu, ConfirmDialog, Modal, Popover, PopoverContent, PopoverTrigger, toast } from "../ui/overlays/index.ts";

export function UiKitPage() {
  const [modalOpen, setModalOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [checked, setChecked] = useState(true);
  const [switched, setSwitched] = useState(true);

  return (
    <PageLayout
      variant="settings"
      header={
        <PageHeader
          title="UI Kit"
          badges={<Badge tone="brand">设计系统</Badge>}
          subtitle="组件与模式的统一展示页"
        />
      }
    >
      <div className="space-y-5">
        <Card>
          <CardHeader>
            <CardTitle>按钮与徽标</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <Button variant="primary">主要操作</Button>
            <Button variant="secondary">次要操作</Button>
            <Button variant="outline">描边</Button>
            <Button variant="ghost">幽灵</Button>
            <Button variant="danger">危险</Button>
            <Button variant="link">链接</Button>
            <Button loading>加载中</Button>
            <Badge>默认</Badge>
            <Badge tone="info">信息</Badge>
            <Badge tone="success">成功</Badge>
            <Badge tone="warning">警告</Badge>
            <Badge tone="danger">危险</Badge>
            <Badge tone="brand">品牌</Badge>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>表单与头像</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <label className="block">
              <FieldLabel htmlFor="kit-name">名称</FieldLabel>
              <Input id="kit-name" placeholder="请输入名称" />
            </label>
            <label className="block">
              <FieldLabel htmlFor="kit-select">选择</FieldLabel>
              <Select id="kit-select" defaultValue="a">
                <option value="a">选项 A</option>
                <option value="b">选项 B</option>
              </Select>
            </label>
            <label className="block sm:col-span-2">
              <FieldLabel htmlFor="kit-desc">描述</FieldLabel>
              <Textarea id="kit-desc" placeholder="多行文本" />
            </label>
            <div className="flex items-center gap-3">
              <Checkbox checked={checked} onCheckedChange={(value) => setChecked(value === true)} aria-label="复选框" />
              <span className="text-[12.5px] text-[var(--text-2)]">复选框</span>
              <Switch checked={switched} onCheckedChange={setSwitched} aria-label="开关" />
              <span className="text-[12.5px] text-[var(--text-2)]">开关</span>
            </div>
            <div className="flex items-center gap-2">
              <Avatar name="主助手" seed="main" />
              <Avatar name="Scout" seed="scout" square />
              <Tooltip content="提示内容">
                <Button variant="ghost">悬停提示</Button>
              </Tooltip>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>浮层与反馈</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <Button onClick={() => setModalOpen(true)}>打开 Modal</Button>
            <Button onClick={() => setConfirmOpen(true)}>打开 Confirm</Button>
            <Button onClick={() => setCommandOpen(true)}>打开 Command</Button>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline">Popover</Button>
              </PopoverTrigger>
              <PopoverContent className="w-56">
                <div className="text-[12.5px] text-[var(--text-2)]">Popover 内容</div>
              </PopoverContent>
            </Popover>
            <Button onClick={() => toast.success("操作成功")}>Toast</Button>
            <Spinner />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Tabs 与状态</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Tabs defaultValue="one">
              <TabsList>
                <TabsTrigger value="one">概览</TabsTrigger>
                <TabsTrigger value="two">配置</TabsTrigger>
              </TabsList>
              <TabsContent value="one" className="pt-3 text-[12.5px] text-[var(--text-2)]">
                概览内容
              </TabsContent>
              <TabsContent value="two" className="pt-3 text-[12.5px] text-[var(--text-2)]">
                配置内容
              </TabsContent>
            </Tabs>
            <EmptyState title="暂无数据" description="这里是统一空状态" />
            <ErrorState title="加载失败" message="这里是统一错误状态" onRetry={() => undefined} />
          </CardContent>
        </Card>
      </div>

      <Modal
        open={modalOpen}
        onOpenChange={setModalOpen}
        title="示例 Modal"
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button variant="primary" onClick={() => setModalOpen(false)}>
              确定
            </Button>
          </>
        }
      >
        <div className="text-[12.5px] leading-6 text-[var(--text-2)]">
          统一 Modal 自动适配桌面居中与移动端底部弹层，并处理焦点陷阱、Escape 与遮罩关闭。
        </div>
      </Modal>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="确认操作"
        description="确认执行该操作？"
        onConfirm={() => setConfirmOpen(false)}
      />
      <CommandMenu
        open={commandOpen}
        onOpenChange={setCommandOpen}
        items={[
          { id: "1", label: "前往设置", onSelect: () => toast("前往设置") },
          { id: "2", label: "打开对话", onSelect: () => toast("打开对话") },
        ]}
      />
    </PageLayout>
  );
}
