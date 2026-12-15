import { useState, type ReactNode } from 'react';
import { CloseOutlined } from '@ant-design/icons';

// 通用提示横条：--info-soft 背景 + 左侧 3px --info 竖条（方案 6.14）
export default function NoticeBanner({ children }: { children: ReactNode }) {
  const [closed, setClosed] = useState(false);
  if (closed) return null;
  return (
    <div className="notice-banner" role="status">
      <span className="notice-banner-text">{children}</span>
      <button type="button" className="notice-close-btn" aria-label="关闭提示" onClick={() => setClosed(true)}>
        <CloseOutlined aria-hidden="true" />
      </button>
    </div>
  );
}
