<script setup lang="ts">
import { useData, useRoute } from 'vitepress';
import { computed } from 'vue';

const { localeIndex } = useData();
const route = useRoute();

const isZh = computed(
  () => localeIndex.value === 'zh' || route.path === '/zh' || route.path.startsWith('/zh/'),
);

function targetHref(targetLang: 'en' | 'zh'): string {
  let path = route.path || '/';
  if (path.endsWith('/index.html')) {
    path = path.slice(0, -'index.html'.length) || '/';
  }
  const basePath = path.replace(/^\/zh(?=\/|$)/, '') || '/';
  if (targetLang === 'en') {
    return basePath;
  }
  return basePath === '/' ? '/zh/' : `/zh${basePath.startsWith('/') ? basePath : `/${basePath}`}`;
}

const enHref = computed(() => targetHref('en'));
const zhHref = computed(() => targetHref('zh'));
</script>

<template>
  <nav
    class="language-switcher"
    :aria-label="isZh ? '语言选择' : 'Language selection'"
  >
    <a
      :href="enHref"
      class="language-option"
      :class="{ 'language-option-current': !isZh }"
      :aria-current="!isZh ? 'true' : undefined"
      :aria-label="!isZh ? 'Current language: English' : 'Switch to English'"
    >
      EN
    </a>
    <a
      :href="zhHref"
      class="language-option"
      :class="{ 'language-option-current': isZh }"
      :aria-current="isZh ? 'true' : undefined"
      :aria-label="isZh ? '当前语言：中文' : '切换到中文'"
    >
      中文
    </a>
  </nav>
</template>
