import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 루트 실행 명령은 빌드 결과를 백엔드에서 직접 제공한다.
export default defineConfig({ base: "/dashboard/", plugins: [react()] });
